import { describe, expect, it } from "vitest";
import {
  estimateMessagesChars,
  estimateTokensFromChars,
  extractResponseUsage,
  prepareChatRequestBody,
  relaySseUsageStream,
  type StreamUsageSummary,
} from "../../src/gateway/usage-stream";

function chunkStream(chunks: string[], delayMs = 0): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

describe("usage capture helpers", () => {
  it("estimates characters and tokens from messages and non-streaming JSON", () => {
    const chars = estimateMessagesChars([
      { role: "system", content: "1234" },
      { role: "user", content: [{ type: "text", text: "12345678" }] },
    ]);
    expect(chars).toBe(12);
    expect(estimateTokensFromChars(chars)).toBe(3);

    expect(
      extractResponseUsage(
        JSON.stringify({
          choices: [{ message: { content: "hello world!" } }],
          usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 },
        }),
        chars,
      ),
    ).toEqual({
      tokensIn: 15,
      tokensOut: 7,
      estimated: false,
    });

    expect(
      extractResponseUsage(
        JSON.stringify({
          choices: [{ message: { content: "12345678" } }],
        }),
        chars,
      ),
    ).toEqual({
      tokensIn: 3,
      tokensOut: 2,
      estimated: true,
    });
  });

  it("injects stream_options.include_usage only when stream is true and unset", () => {
    expect(prepareChatRequestBody({ model: "a", messages: [], stream: false })).toEqual({
      body: { model: "a", messages: [], stream: false },
      stripInjectedUsageChunk: false,
    });

    expect(prepareChatRequestBody({ model: "a", messages: [], stream: true })).toEqual({
      body: {
        model: "a",
        messages: [],
        stream: true,
        stream_options: { include_usage: true },
      },
      stripInjectedUsageChunk: true,
    });

    expect(
      prepareChatRequestBody({
        model: "a",
        messages: [],
        stream: true,
        stream_options: { include_usage: true },
      }),
    ).toEqual({
      body: {
        model: "a",
        messages: [],
        stream: true,
        stream_options: { include_usage: true },
      },
      stripInjectedUsageChunk: false,
    });

    expect(
      prepareChatRequestBody({
        model: "a",
        messages: [],
        stream: true,
        stream_options: { include_usage: false },
      }),
    ).toEqual({
      body: {
        model: "a",
        messages: [],
        stream: true,
        stream_options: { include_usage: false },
      },
      stripInjectedUsageChunk: false,
    });
  });

  it("handles split data: lines across chunks, strips injected empty-choices usage chunk, and captures usage", async () => {
    const upstream = chunkStream([
      'data: {"choices":[{"delta":{"content":"hel',
      'lo"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n",
    ]);

    let summary: StreamUsageSummary | undefined;
    const relayed = relaySseUsageStream(upstream, {
      promptChars: 8,
      stripInjectedUsageChunk: true,
      onComplete: (result) => {
        summary = result;
      },
    });

    const out = await readAll(relayed);
    expect(out).toContain('"content":"hello"');
    expect(out).toContain("data: [DONE]");
    expect(out).not.toContain('"usage"');
    expect(summary).toMatchObject({
      aborted: false,
      tokensIn: 11,
      tokensOut: 4,
      estimated: false,
    });
  });

  it("keeps empty-choices usage chunk when client explicitly requested usage", async () => {
    const upstream = chunkStream([
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n',
      "data: [DONE]\n\n",
    ]);

    let summary: StreamUsageSummary | undefined;
    const relayed = relaySseUsageStream(upstream, {
      promptChars: 8,
      stripInjectedUsageChunk: false,
      onComplete: (result) => {
        summary = result;
      },
    });

    const out = await readAll(relayed);
    expect(out).toContain('"usage"');
    expect(summary).toMatchObject({
      aborted: false,
      tokensIn: 5,
      tokensOut: 2,
      estimated: false,
    });
  });

  it("falls back to character estimation when stream omits usage", async () => {
    const upstream = chunkStream([
      'data: {"choices":[{"delta":{"content":"12345678"}}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    let summary: StreamUsageSummary | undefined;
    const relayed = relaySseUsageStream(upstream, {
      promptChars: 16,
      stripInjectedUsageChunk: true,
      onComplete: (result) => {
        summary = result;
      },
    });

    await readAll(relayed);
    expect(summary).toMatchObject({
      aborted: false,
      tokensIn: 4,
      tokensOut: 2,
      estimated: true,
    });
  });

  it("records aborted status and partial estimated tokens when reader cancels mid-stream", async () => {
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"12345678"}}]}\n\n'),
        );
      },
    });

    let summary: StreamUsageSummary | undefined;
    const relayed = relaySseUsageStream(upstream, {
      promptChars: 12,
      stripInjectedUsageChunk: true,
      onComplete: (result) => {
        summary = result;
      },
    });

    const reader = relayed.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("12345678");
    await reader.cancel("client aborted");

    expect(summary).toMatchObject({
      aborted: true,
      tokensIn: 3,
      tokensOut: 2,
      estimated: true,
    });
  });
});

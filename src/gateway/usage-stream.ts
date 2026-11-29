export interface StreamUsageSummary {
  aborted: boolean;
  tokensIn: number;
  tokensOut: number;
  estimated: boolean;
}

export interface RelaySseOptions {
  promptChars: number;
  stripInjectedUsageChunk: boolean;
  signal?: AbortSignal;
  onFirstByte?: () => void;
  onComplete: (summary: StreamUsageSummary) => void;
}

export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) {
    return 0;
  }
  return Math.ceil(chars / 4);
}

export function estimateMessagesChars(messages: unknown): number {
  if (!Array.isArray(messages)) {
    return 0;
  }
  let total = 0;
  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    if (typeof msg.name === "string") {
      total += msg.name.length;
    }
    if (typeof msg.content === "string") {
      total += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part === "string") {
          total += part.length;
        } else if (isRecord(part) && typeof part.text === "string") {
          total += part.text.length;
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      total += JSON.stringify(msg.tool_calls).length;
    }
  }
  return total;
}

export function estimateRequestPromptChars(body: Record<string, unknown>): number {
  let total = estimateMessagesChars(body.messages);
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    total += JSON.stringify(body.tools).length;
  }
  return total;
}

export function extractResponseUsage(
  rawBody: string,
  promptChars: number,
): { tokensIn: number; tokensOut: number; estimated: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return {
      tokensIn: estimateTokensFromChars(promptChars),
      tokensOut: estimateTokensFromChars(rawBody.length),
      estimated: true,
    };
  }

  if (!isRecord(parsed)) {
    return {
      tokensIn: estimateTokensFromChars(promptChars),
      tokensOut: estimateTokensFromChars(rawBody.length),
      estimated: true,
    };
  }

  const usage = isRecord(parsed.usage) ? parsed.usage : undefined;
  const promptTokens = nonNegativeInt(usage?.prompt_tokens);
  const completionTokens = nonNegativeInt(usage?.completion_tokens);
  const totalTokens = nonNegativeInt(usage?.total_tokens);

  if (promptTokens !== undefined && completionTokens !== undefined) {
    return {
      tokensIn: promptTokens,
      tokensOut: completionTokens,
      estimated: false,
    };
  }

  if (promptTokens === undefined && completionTokens === undefined && totalTokens !== undefined) {
    const estimatedIn = Math.min(totalTokens, estimateTokensFromChars(promptChars));
    return {
      tokensIn: estimatedIn,
      tokensOut: Math.max(0, totalTokens - estimatedIn),
      estimated: true,
    };
  }

  const outChars = extractChoicesChars(parsed.choices);
  return {
    tokensIn: promptTokens ?? estimateTokensFromChars(promptChars),
    tokensOut: completionTokens ?? estimateTokensFromChars(outChars),
    estimated: true,
  };
}

export function prepareChatRequestBody(body: Record<string, unknown>): {
  body: Record<string, unknown>;
  stripInjectedUsageChunk: boolean;
} {
  if (body.stream !== true) {
    return { body, stripInjectedUsageChunk: false };
  }

  const existingOptions = isRecord(body.stream_options) ? body.stream_options : undefined;
  if (existingOptions && existingOptions.include_usage !== undefined) {
    return { body, stripInjectedUsageChunk: false };
  }

  return {
    body: {
      ...body,
      stream_options: {
        ...(existingOptions ?? {}),
        include_usage: true,
      },
    },
    stripInjectedUsageChunk: true,
  };
}

export function relaySseUsageStream(
  upstream: ReadableStream<Uint8Array>,
  options: RelaySseOptions,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let buffer = "";
  let dropNextBlankLine = false;
  let completionChars = 0;
  let usagePromptTokens: number | undefined;
  let usageCompletionTokens: number | undefined;
  let usageTotalTokens: number | undefined;
  let sawDone = false;
  let settled = false;
  let firstByteSeen = false;

  const parseDataPayload = (payload: string): { isEmptyChoicesUsage: boolean } => {
    if (payload === "[DONE]") {
      sawDone = true;
      return { isEmptyChoicesUsage: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return { isEmptyChoicesUsage: false };
    }
    if (!isRecord(parsed)) {
      return { isEmptyChoicesUsage: false };
    }

    if (Array.isArray(parsed.choices)) {
      completionChars += extractChoicesChars(parsed.choices);
    }

    const usage = isRecord(parsed.usage) ? parsed.usage : undefined;
    if (usage && !sawDone) {
      const prompt = nonNegativeInt(usage.prompt_tokens);
      const completion = nonNegativeInt(usage.completion_tokens);
      const total = nonNegativeInt(usage.total_tokens);
      if (prompt !== undefined) usagePromptTokens = prompt;
      if (completion !== undefined) usageCompletionTokens = completion;
      if (total !== undefined) usageTotalTokens = total;
    }

    const isEmptyChoicesUsage =
      Array.isArray(parsed.choices) && parsed.choices.length === 0 && usage !== undefined;
    return { isEmptyChoicesUsage };
  };

  const processLine = (trimmed: string): { strip: boolean } => {
    if (dropNextBlankLine && trimmed === "") {
      dropNextBlankLine = false;
      return { strip: true };
    }
    dropNextBlankLine = false;

    if (trimmed.startsWith("data:")) {
      const payload = trimmed.slice(5).trim();
      const { isEmptyChoicesUsage } = parseDataPayload(payload);
      if (options.stripInjectedUsageChunk && isEmptyChoicesUsage) {
        dropNextBlankLine = true;
        return { strip: true };
      }
    }
    return { strip: false };
  };

  const finalize = (aborted: boolean) => {
    if (settled) return;
    settled = true;
    options.signal?.removeEventListener("abort", onAbort);

    if (usagePromptTokens !== undefined && usageCompletionTokens !== undefined) {
      options.onComplete({
        aborted,
        tokensIn: usagePromptTokens,
        tokensOut: usageCompletionTokens,
        estimated: false,
      });
      return;
    }

    if (
      usagePromptTokens === undefined &&
      usageCompletionTokens === undefined &&
      usageTotalTokens !== undefined
    ) {
      const estimatedIn = Math.min(usageTotalTokens, estimateTokensFromChars(options.promptChars));
      options.onComplete({
        aborted,
        tokensIn: estimatedIn,
        tokensOut: Math.max(0, usageTotalTokens - estimatedIn),
        estimated: true,
      });
      return;
    }

    options.onComplete({
      aborted,
      tokensIn: usagePromptTokens ?? estimateTokensFromChars(options.promptChars),
      tokensOut: usageCompletionTokens ?? estimateTokensFromChars(completionChars),
      estimated: true,
    });
  };

  const onAbort = () => {
    finalize(true);
    void reader.cancel("client aborted").catch(() => {});
  };

  options.signal?.addEventListener("abort", onAbort, { once: true });

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.length > 0) {
              const trimmed = buffer.replace(/\r$/, "");
              const { strip } = processLine(trimmed);
              if (options.stripInjectedUsageChunk && !strip) {
                controller.enqueue(encoder.encode(buffer));
              }
              buffer = "";
            }
            finalize(Boolean(options.signal?.aborted));
            controller.close();
            return;
          }

          if (!firstByteSeen && value.byteLength > 0) {
            firstByteSeen = true;
            options.onFirstByte?.();
          }

          if (!options.stripInjectedUsageChunk) {
            // Forward unchanged immediately; side buffer parses complete lines without delaying output.
            controller.enqueue(value);
            buffer += decoder.decode(value, { stream: true });
            let nlIdx = buffer.indexOf("\n");
            while (nlIdx !== -1) {
              const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
              buffer = buffer.slice(nlIdx + 1);
              processLine(line);
              nlIdx = buffer.indexOf("\n");
            }
            return;
          }

          buffer += decoder.decode(value, { stream: true });
          const outParts: string[] = [];
          let nlIdx = buffer.indexOf("\n");
          while (nlIdx !== -1) {
            const rawLine = buffer.slice(0, nlIdx + 1);
            buffer = buffer.slice(nlIdx + 1);
            const trimmed = rawLine.replace(/\r?\n$/, "");
            const { strip } = processLine(trimmed);
            if (!strip) {
              outParts.push(rawLine);
            }
            nlIdx = buffer.indexOf("\n");
          }
          if (outParts.length > 0) {
            controller.enqueue(encoder.encode(outParts.join("")));
            return;
          }
        }
      } catch (error) {
        finalize(Boolean(options.signal?.aborted));
        if (!options.signal?.aborted) {
          controller.error(error);
        } else {
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        }
      }
    },
    cancel(reason) {
      finalize(true);
      return reader.cancel(reason).catch(() => {});
    },
  });
}

function extractChoicesChars(choices: unknown): number {
  if (!Array.isArray(choices)) {
    return 0;
  }
  let total = 0;
  for (const choice of choices) {
    if (!isRecord(choice)) continue;
    for (const part of [choice.delta, choice.message]) {
      if (!isRecord(part)) continue;
      if (typeof part.content === "string") {
        total += part.content.length;
      }
      if (typeof part.reasoning_content === "string") {
        total += part.reasoning_content.length;
      }
      if (Array.isArray(part.tool_calls)) {
        total += JSON.stringify(part.tool_calls).length;
      }
    }
  }
  return total;
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

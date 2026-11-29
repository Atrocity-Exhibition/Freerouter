import { applyProviderAuth } from "../registry/auth";
import type { Provider } from "../registry/schema";
import { joinUrl } from "../sync/fetch-models";
import { errorMessage } from "../util/errors";
import { prepareChatRequestBody } from "./usage-stream";

const HOP_BY_HOP_HEADERS = new Set([
  "accept-encoding",
  "authorization",
  "connection",
  "content-length",
  "cookie",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export class UpstreamTimeoutError extends Error {
  constructor(providerId: string) {
    super(`Provider "${providerId}" timed out.`);
    this.name = "UpstreamTimeoutError";
  }
}

export class UpstreamError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "UpstreamError";
  }
}

export interface ForwardChatOptions {
  provider: Provider;
  modelId: string;
  body: Record<string, unknown>;
  apiKey: string;
  timeoutMs: number;
  clientHeaders?: Headers;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface ForwardChatResult {
  response: Response;
  model: string;
  stripInjectedUsageChunk: boolean;
  startedAt: number;
  ttfbMs: number;
}

export async function forwardChatCompletion(
  options: ForwardChatOptions,
): Promise<ForwardChatResult> {
  const {
    provider,
    modelId,
    body,
    apiKey,
    timeoutMs,
    clientHeaders,
    signal,
    fetchImpl = fetch,
  } = options;
  const url = joinUrl(provider.base_url, "/chat/completions");
  const stream = body.stream === true;
  const { body: preparedBody, stripInjectedUsageChunk } = prepareChatRequestBody(body);
  const headers = buildUpstreamHeaders({
    clientHeaders,
    provider,
    apiKey,
    stream,
  });

  const timeoutController = new AbortController();
  const timeout = setTimeout(() => timeoutController.abort(), timeoutMs);
  const signals = [timeoutController.signal, signal].filter(
    (candidate): candidate is AbortSignal => candidate !== undefined,
  );

  const startedAt = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...preparedBody, model: modelId }),
      signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
    });
    return {
      response,
      model: `${provider.id}/${modelId}`,
      stripInjectedUsageChunk,
      startedAt,
      ttfbMs: Date.now() - startedAt,
    };
  } catch (error) {
    if (timeoutController.signal.aborted) {
      throw new UpstreamTimeoutError(provider.id);
    }
    if (signal?.aborted) {
      throw error;
    }
    throw new UpstreamError(`Provider "${provider.id}" request failed: ${errorMessage(error)}`, {
      cause: error,
    });
  } finally {
    clearTimeout(timeout);
  }
}

function buildUpstreamHeaders(options: {
  clientHeaders?: Headers;
  provider: Provider;
  apiKey: string;
  stream: boolean;
}): Record<string, string> {
  const { clientHeaders, provider, apiKey, stream } = options;
  const headers: Record<string, string> = {};

  if (clientHeaders) {
    for (const [name, value] of clientHeaders.entries()) {
      const lower = name.toLowerCase();
      if (
        HOP_BY_HOP_HEADERS.has(lower) ||
        lower.startsWith("x-forwarded-") ||
        lower === "x-real-ip"
      ) {
        continue;
      }
      headers[lower] = value;
    }
  }

  for (const [name, value] of Object.entries(provider.extra_headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  headers["content-type"] = "application/json";
  headers.accept = stream ? "text/event-stream" : "application/json";
  applyProviderAuth(headers, provider, apiKey);
  return headers;
}

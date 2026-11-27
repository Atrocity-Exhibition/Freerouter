import { applyProviderAuth } from "../registry/auth";
import type { Provider } from "../registry/schema";
import { errorMessage, ProviderHttpError, ProviderUnreachableError } from "../util/errors";
import { type NormalizedModel, normalizeModelsResponse } from "./normalize";

export interface FetchModelsOptions {
  provider: Provider;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function fetchProviderModels(options: FetchModelsOptions): Promise<NormalizedModel[]> {
  const { provider, apiKey, timeoutMs = 30_000, fetchImpl = fetch } = options;
  const url = joinUrl(provider.base_url, provider.models_endpoint);
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...provider.extra_headers,
  };

  if (apiKey) {
    applyProviderAuth(headers, provider, apiKey);
  }

  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ProviderUnreachableError(
      `Provider "${provider.id}" is unreachable at ${url}: ${errorMessage(error)}`,
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new ProviderHttpError(
      provider.id,
      response.status,
      `Provider "${provider.id}" returned HTTP ${response.status}${body ? `: ${truncate(body, 300)}` : ""}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new ProviderHttpError(
      provider.id,
      response.status,
      `Provider "${provider.id}" returned invalid JSON: ${errorMessage(error)}`,
    );
  }

  return normalizeModelsResponse(body);
}

export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...`;
}

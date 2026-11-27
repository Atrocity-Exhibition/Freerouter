import type { Provider } from "./schema";

export function applyProviderAuth(
  headers: Record<string, string>,
  provider: Provider,
  apiKey: string,
): void {
  if (provider.auth.type === "bearer") {
    headers.Authorization = `Bearer ${apiKey}`;
    return;
  }
  headers[provider.auth.header] = apiKey;
}

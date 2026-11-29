import type { Provider } from "./schema";

export function applyProviderAuth(
  headers: Record<string, string>,
  provider: Provider,
  apiKey: string,
): void {
  if (provider.auth.type === "bearer") {
    headers.authorization = `Bearer ${apiKey}`;
    return;
  }
  if (provider.auth.type === "header") {
    headers[provider.auth.header.toLowerCase()] = apiKey;
  }
}

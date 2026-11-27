import type { FreeRuleModel } from "../registry/free-rules";

export interface NormalizedModel extends FreeRuleModel {
  id: string;
  contextLength: number | null;
  supportsTools: boolean | null;
  pricing?: {
    prompt?: unknown;
    completion?: unknown;
  };
}

export function normalizeModelsResponse(body: unknown): NormalizedModel[] {
  const data = extractData(body);
  const models: NormalizedModel[] = [];

  for (const item of data) {
    if (!isRecord(item) || typeof item.id !== "string" || item.id.length === 0) {
      continue;
    }
    models.push({
      id: item.id,
      contextLength: toInteger(item.context_length ?? item.context_window),
      supportsTools: readSupportsTools(item),
      pricing: isRecord(item.pricing)
        ? { prompt: item.pricing.prompt, completion: item.pricing.completion }
        : undefined,
    });
  }

  return models;
}

function extractData(body: unknown): unknown[] {
  if (Array.isArray(body)) {
    return body;
  }
  if (isRecord(body) && Array.isArray(body.data)) {
    return body.data;
  }
  throw new Error("Unexpected /models response: expected an array or { data: [] }");
}

function readSupportsTools(item: Record<string, unknown>): boolean | null {
  const direct = toBoolean(item.supports_tools);
  if (direct !== null) {
    return direct;
  }
  if (isRecord(item.capabilities)) {
    return toBoolean(item.capabilities.tools);
  }
  return null;
}

function toInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return Number(value);
  }
  return null;
}

function toBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

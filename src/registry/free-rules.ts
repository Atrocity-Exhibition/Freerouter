import type { FreeRule } from "./schema";

export interface FreeRuleModel {
  id: string;
  pricing?: {
    prompt?: unknown;
    completion?: unknown;
  };
}

export function isFreeModel(model: FreeRuleModel, rule: FreeRule): boolean {
  switch (rule.type) {
    case "suffix":
      return model.id.endsWith(rule.value);
    case "prefix":
      return model.id.startsWith(rule.value);
    case "allowlist":
      return rule.value.includes(model.id);
    case "price_zero": {
      const prompt = numericPrice(model.pricing?.prompt);
      const completion = numericPrice(model.pricing?.completion);
      return prompt === 0 && completion === 0;
    }
    default:
      return false;
  }
}

function numericPrice(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

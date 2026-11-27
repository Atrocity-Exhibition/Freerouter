import { describe, expect, it } from "vitest";
import { isFreeModel } from "../../src/registry/free-rules";

describe("isFreeModel", () => {
  it("matches ids by suffix", () => {
    const rule = { type: "suffix" as const, value: ":free" };
    expect(isFreeModel({ id: "model-a:free" }, rule)).toBe(true);
    expect(isFreeModel({ id: "model-a" }, rule)).toBe(false);
  });

  it("matches ids by allowlist", () => {
    const rule = { type: "allowlist" as const, value: ["model-a", "model-b"] };
    expect(isFreeModel({ id: "model-a" }, rule)).toBe(true);
    expect(isFreeModel({ id: "model-c" }, rule)).toBe(false);
  });

  it("matches ids by prefix", () => {
    const rule = { type: "prefix" as const, value: "free/" };
    expect(isFreeModel({ id: "free/glm-5.3" }, rule)).toBe(true);
    expect(isFreeModel({ id: "paid/glm-5.3" }, rule)).toBe(false);
    expect(isFreeModel({ id: "Free/glm-5.3" }, rule)).toBe(false);
  });

  it("matches price_zero only when prompt and completion are both zero", () => {
    const rule = { type: "price_zero" as const };
    expect(
      isFreeModel({ id: "model-a", pricing: { prompt: "0", completion: "0.0000" } }, rule),
    ).toBe(true);
    expect(isFreeModel({ id: "model-a", pricing: { prompt: "0", completion: "1.5" } }, rule)).toBe(
      false,
    );
    expect(isFreeModel({ id: "model-a", pricing: { prompt: "0.5", completion: "0" } }, rule)).toBe(
      false,
    );
  });

  it("does not treat missing pricing as free", () => {
    expect(isFreeModel({ id: "model-a" }, { type: "price_zero" })).toBe(false);
    expect(isFreeModel({ id: "model-a", pricing: {} }, { type: "price_zero" })).toBe(false);
  });
});

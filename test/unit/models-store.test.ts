import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../../src/store/db";
import { listModels, upsertModels } from "../../src/store/models";

let db: DatabaseSync;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
});

function models(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `model-${index}:free`,
    contextLength: null,
    supportsTools: null,
  }));
}

describe("upsertModels", () => {
  it("syncs more models than the SQLite variable limit", () => {
    upsertModels(db, "mock", models(1_200), "2026-01-01T00:00:00.000Z");

    expect(listModels(db, { provider: "mock" })).toHaveLength(1_200);
  });

  it("marks missing models inactive instead of deleting them", () => {
    upsertModels(db, "mock", models(2), "2026-01-01T00:00:00.000Z");
    upsertModels(
      db,
      "mock",
      [{ id: "model-0:free", contextLength: null, supportsTools: null }],
      "2026-01-02T00:00:00.000Z",
    );

    const rows = db
      .prepare("SELECT model_id, active FROM models WHERE provider = ? ORDER BY model_id")
      .all("mock") as { model_id: string; active: number }[];
    expect(rows).toEqual([
      { model_id: "model-0:free", active: 1 },
      { model_id: "model-1:free", active: 0 },
    ]);
  });

  it("marks every model inactive when a provider returns an empty catalog", () => {
    upsertModels(db, "mock", models(2), "2026-01-01T00:00:00.000Z");
    upsertModels(db, "mock", [], "2026-01-02T00:00:00.000Z");

    expect(listModels(db, { provider: "mock" })).toEqual([]);
  });
});

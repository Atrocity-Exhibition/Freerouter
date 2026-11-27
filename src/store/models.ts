import type { DatabaseSync } from "node:sqlite";
import type { NormalizedModel } from "../sync/normalize";

export interface ModelRow {
  provider: string;
  model_id: string;
  context_length: number | null;
  supports_tools: number | null;
  synced_at: string;
}

export interface ListModelsFilter {
  provider?: string;
  search?: string;
  tools?: boolean;
}

export function upsertModels(
  db: DatabaseSync,
  provider: string,
  models: NormalizedModel[],
  syncedAt: string,
): void {
  db.exec("BEGIN");
  try {
    const upsert = db.prepare(`
      INSERT INTO models (provider, model_id, context_length, supports_tools, synced_at, active)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(provider, model_id) DO UPDATE SET
        context_length = excluded.context_length,
        supports_tools = excluded.supports_tools,
        synced_at = excluded.synced_at,
        active = 1
    `);

    for (const model of models) {
      upsert.run(
        provider,
        model.id,
        model.contextLength,
        model.supportsTools === null ? null : model.supportsTools ? 1 : 0,
        syncedAt,
      );
    }

    if (models.length === 0) {
      db.prepare("UPDATE models SET active = 0 WHERE provider = ?").run(provider);
    } else {
      const placeholders = models.map(() => "?").join(", ");
      db.prepare(
        `UPDATE models SET active = 0 WHERE provider = ? AND model_id NOT IN (${placeholders})`,
      ).run(provider, ...models.map((model) => model.id));
    }

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getActiveModel(
  db: DatabaseSync,
  provider: string,
  modelId: string,
): ModelRow | undefined {
  return db
    .prepare(
      "SELECT provider, model_id, context_length, supports_tools, synced_at FROM models WHERE active = 1 AND provider = ? AND model_id = ?",
    )
    .get(provider, modelId) as ModelRow | undefined;
}

export function markModelInactive(db: DatabaseSync, provider: string, modelId: string): void {
  db.prepare("UPDATE models SET active = 0 WHERE provider = ? AND model_id = ?").run(
    provider,
    modelId,
  );
}

export function listModels(db: DatabaseSync, filter: ListModelsFilter = {}): ModelRow[] {
  let sql =
    "SELECT provider, model_id, context_length, supports_tools, synced_at FROM models WHERE active = 1";
  const params: (string | number)[] = [];

  if (filter.provider) {
    sql += " AND provider = ?";
    params.push(filter.provider);
  }
  if (filter.search) {
    sql += " AND model_id LIKE ? ESCAPE '\\'";
    params.push(`%${escapeLike(filter.search)}%`);
  }
  if (filter.tools) {
    sql += " AND supports_tools = 1";
  }

  sql += " ORDER BY provider ASC, model_id ASC";
  return db.prepare(sql).all(...params) as unknown as ModelRow[];
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

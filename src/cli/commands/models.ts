import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { openDatabase } from "../../store/db";
import { listModels, type ModelRow } from "../../store/models";

interface ModelsOptions {
  provider?: string;
  search?: string;
  tools?: boolean;
  json?: boolean;
}

export function modelsCommand(): Command {
  return new Command("models")
    .description("List free models in the local cache")
    .option("--provider <id>", "filter by provider id")
    .option("--search <text>", "filter by model id")
    .option("--tools", "only models that support tool calling")
    .option("--json", "print machine-readable output")
    .action(async (options: ModelsOptions) => {
      await loadConfig();
      const db = openDatabase();
      let rows: ModelRow[];
      try {
        rows = listModels(db, {
          provider: options.provider,
          search: options.search,
          tools: options.tools,
        });
      } finally {
        db.close();
      }

      if (options.json) {
        console.log(
          JSON.stringify(
            rows.map((row) => ({
              model: `${row.provider}/${row.model_id}`,
              provider: row.provider,
              id: row.model_id,
              context_length: row.context_length,
              supports_tools: row.supports_tools === 1,
              synced_at: row.synced_at,
            })),
            null,
            2,
          ),
        );
        return;
      }

      if (rows.length === 0) {
        console.log("No free models cached. Run `freerouter sync`.");
        return;
      }

      for (const row of rows) {
        const details = [
          row.context_length ? `ctx=${row.context_length}` : undefined,
          row.supports_tools === 1 ? "tools" : undefined,
        ].filter((detail): detail is string => detail !== undefined);
        const suffix = details.length > 0 ? `  ${details.join(" ")}` : "";
        console.log(`${row.provider}/${row.model_id}${suffix}`);
      }
    });
}

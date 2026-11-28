import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { hasConfiguredKeys } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import { openDatabase } from "../../store/db";
import { listModels, type ModelRow } from "../../store/models";

interface ModelsOptions {
  provider?: string;
  search?: string;
  tools?: boolean;
  enabled?: boolean;
  json?: boolean;
}

export function modelsCommand(): Command {
  return new Command("models")
    .description("List free models in the local cache")
    .option("--provider <id>", "filter by provider id")
    .option("--search <text>", "filter by model id")
    .option("--tools", "only models that support tool calling")
    .option("--enabled", "only models enabled in config")
    .option("--json", "print machine-readable output")
    .action(async (options: ModelsOptions) => {
      const config = await loadConfig();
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

      const entries = rows.map((row) => {
        const model = `${row.provider}/${row.model_id}`;
        const disabled =
          config.disabled_providers.includes(row.provider) ||
          config.disabled_models.includes(model);
        return { row, model, disabled };
      });
      const visible = options.enabled ? entries.filter((entry) => !entry.disabled) : entries;

      if (options.json) {
        console.log(
          JSON.stringify(
            visible.map(({ row, model, disabled }) => ({
              model,
              provider: row.provider,
              id: row.model_id,
              context_length: row.context_length,
              supports_tools: row.supports_tools === 1,
              synced_at: row.synced_at,
              disabled,
            })),
            null,
            2,
          ),
        );
        return;
      }

      const { providers } = await loadProviders();
      const hasKeys = await hasConfiguredKeys(providers);

      if (visible.length === 0) {
        console.log(
          hasKeys
            ? "No free models cached. Run `freerouter sync`."
            : "No free models cached and no provider keys configured. Run `freerouter setup`.",
        );
        return;
      }

      if (!hasKeys) {
        console.log(
          "Hint: no provider keys configured. Run `freerouter setup` to add providers and keys.",
        );
      }

      for (const { row, model, disabled } of visible) {
        const details = [
          row.context_length ? `ctx=${row.context_length}` : undefined,
          row.supports_tools === 1 ? "tools" : undefined,
          disabled ? "[disabled]" : undefined,
        ].filter((detail): detail is string => detail !== undefined);
        const suffix = details.length > 0 ? `  ${details.join(" ")}` : "";
        console.log(`${model}${suffix}`);
      }
    });
}

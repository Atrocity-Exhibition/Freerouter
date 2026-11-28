import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { resolveProviderKeys } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import { openDatabase } from "../../store/db";
import { listModels, type ModelRow } from "../../store/models";

interface ModelsOptions {
  provider?: string;
  search?: string;
  tools?: boolean;
  enabled?: boolean;
  all?: boolean;
  json?: boolean;
}

export function modelsCommand(): Command {
  return new Command("models")
    .description("List free models in the local cache")
    .option("--provider <id>", "filter by provider id")
    .option("--search <text>", "filter by model id")
    .option("--tools", "only models that support tool calling")
    .option("--enabled", "only models enabled in config")
    .option("--all", "include models from providers without a configured key")
    .option("--json", "print machine-readable output")
    .action(async (options: ModelsOptions) => {
      const config = await loadConfig();
      const { providers } = await loadProviders();
      const resolvedKeys = await resolveProviderKeys(providers);
      const usableProviders = new Set(
        providers
          .filter((provider) => resolvedKeys.has(provider.id) || !provider.key_env)
          .map((provider) => provider.id),
      );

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
        const configured = usableProviders.has(row.provider);
        return { row, model, disabled, configured };
      });
      const afterKeyFilter = options.all ? entries : entries.filter((entry) => entry.configured);
      const visible = options.enabled
        ? afterKeyFilter.filter((entry) => !entry.disabled)
        : afterKeyFilter;

      if (options.json) {
        console.log(
          JSON.stringify(
            visible.map(({ row, model, disabled, configured }) => ({
              model,
              provider: row.provider,
              id: row.model_id,
              context_length: row.context_length,
              supports_tools: row.supports_tools === 1,
              synced_at: row.synced_at,
              disabled,
              configured,
            })),
            null,
            2,
          ),
        );
        return;
      }

      if (visible.length === 0) {
        const hiddenUnconfigured = options.all
          ? 0
          : entries.filter((entry) => !entry.configured && (!options.enabled || !entry.disabled))
              .length;
        if (hiddenUnconfigured > 0) {
          console.log(
            `No models from configured providers. Set a key with \`freerouter setup\` or run \`freerouter models --all\` to view ${hiddenUnconfigured} unconfigured model(s).`,
          );
          return;
        }
        console.log(
          resolvedKeys.size > 0
            ? "No free models cached. Run `freerouter sync`."
            : "No free models cached and no provider keys configured. Run `freerouter setup`.",
        );
        return;
      }

      for (const { row, model, disabled, configured } of visible) {
        const details = [
          row.context_length ? `ctx=${row.context_length}` : undefined,
          row.supports_tools === 1 ? "tools" : undefined,
          disabled ? "[disabled]" : undefined,
          !configured ? "[no key]" : undefined,
        ].filter((detail): detail is string => detail !== undefined);
        const suffix = details.length > 0 ? `  ${details.join(" ")}` : "";
        console.log(`${model}${suffix}`);
      }
    });
}

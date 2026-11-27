import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { resolveProviderKeys } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import { openDatabase } from "../../store/db";
import { type SyncProviderResult, syncProvider } from "../../sync/sync-provider";
import { BadArgumentsError, MissingKeyError, ProviderUnreachableError } from "../../util/errors";

export function syncCommand(): Command {
  return new Command("sync")
    .description("Fetch free models from providers and update the local cache")
    .argument("[provider]", "only sync this provider id")
    .option("--json", "print machine-readable output")
    .action(async (providerId: string | undefined, options: { json?: boolean }) => {
      await loadConfig();
      const { providers, warnings } = await loadProviders();
      const selected = providerId
        ? providers.filter((provider) => provider.id === providerId)
        : providers;

      if (providerId && selected.length === 0) {
        throw new BadArgumentsError(
          `Unknown provider "${providerId}". Run \`freerouter providers\` to list providers.`,
        );
      }
      if (selected.length === 0) {
        throw new BadArgumentsError("No providers configured.");
      }

      const db = openDatabase();
      const keys = await resolveProviderKeys(selected, { allowPrompt: !options.json });
      const results: SyncProviderResult[] = [];
      try {
        for (const provider of selected) {
          const apiKey = keys.get(provider.id)?.key;
          results.push(await syncProvider(db, provider, { apiKey }));
        }
      } finally {
        db.close();
      }

      const failures = results.filter((result) => !result.ok);
      const allFailed = failures.length === results.length;
      const missingKey = allFailed && failures.every((result) => result.missing_key);

      if (options.json) {
        console.log(JSON.stringify({ results, warnings }, null, 2));
      } else {
        for (const warning of warnings) {
          console.warn(`warning: ${warning}`);
        }
        for (const result of results) {
          if (result.ok) {
            console.log(
              `${result.provider}: ${result.free_models} free / ${result.total_models} models`,
            );
          } else {
            const status = result.status ? ` (HTTP ${result.status})` : "";
            console.error(`${result.provider}: failed${status} - ${result.error}`);
          }
        }
      }

      if (missingKey) {
        const first = failures[0];
        throw new MissingKeyError(first?.provider ?? "provider");
      }
      if (allFailed) {
        throw new ProviderUnreachableError(
          `All providers failed: ${failures.map((failure) => failure.provider).join(", ")}`,
        );
      }
    });
}

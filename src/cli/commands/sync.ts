import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { resolveProviderKeys } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import type { Provider } from "../../registry/schema";
import { openDatabase } from "../../store/db";
import { type SyncProviderResult, syncProvider } from "../../sync/sync-provider";
import { BadArgumentsError, MissingKeyError, ProviderUnreachableError } from "../../util/errors";

interface SyncOptions {
  all?: boolean;
  json?: boolean;
}

interface SkippedProvider {
  provider: string;
  reason: "disabled" | "no_key";
}

export function syncCommand(): Command {
  return new Command("sync")
    .description("Fetch free models from providers and update the local cache")
    .argument("[provider]", "only sync this provider id")
    .option("--all", "also sync disabled providers and providers without a configured key")
    .option("--json", "print machine-readable output")
    .action(async (providerId: string | undefined, options: SyncOptions) => {
      const config = await loadConfig();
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

      const keys = await resolveProviderKeys(selected);
      const toSync: Provider[] = [];
      const skipped: SkippedProvider[] = [];

      if (providerId || options.all) {
        toSync.push(...selected);
      } else {
        for (const provider of selected) {
          if (config.disabled_providers.includes(provider.id)) {
            skipped.push({ provider: provider.id, reason: "disabled" });
          } else if (provider.key_env && !keys.has(provider.id)) {
            skipped.push({ provider: provider.id, reason: "no_key" });
          } else {
            toSync.push(provider);
          }
        }
      }

      const results: SyncProviderResult[] = [];
      if (!options.json) {
        for (const warning of warnings) {
          console.warn(`warning: ${warning}`);
        }
        for (const entry of skipped) {
          const reason = entry.reason === "disabled" ? "disabled" : "no key";
          console.log(`${entry.provider}: skipped (${reason})`);
        }
      }

      if (toSync.length > 0) {
        if (!options.json) {
          console.log("Syncing...");
        }
        const db = openDatabase();
        try {
          for (const provider of toSync) {
            const apiKey = keys.get(provider.id)?.key;
            const result = await syncProvider(db, provider, { apiKey });
            results.push(result);
            if (!options.json) {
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
        } finally {
          db.close();
        }
      } else if (!options.json) {
        console.log("No configured providers to sync. Run `freerouter setup` or pass `--all`.");
      }

      const failures = results.filter((result) => !result.ok);
      const allFailed = results.length > 0 && failures.length === results.length;
      const missingKey = allFailed && failures.every((result) => result.missing_key);

      if (options.json) {
        console.log(JSON.stringify({ results, skipped, warnings }, null, 2));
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

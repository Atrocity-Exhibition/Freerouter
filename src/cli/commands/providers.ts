import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { resolveProviderKeys } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import { openDatabase } from "../../store/db";

export function providersCommand(): Command {
  return new Command("providers")
    .description("List configured providers")
    .option("--enabled", "only providers enabled in config")
    .option("--json", "print machine-readable output")
    .action(async (options: { enabled?: boolean; json?: boolean }) => {
      const config = await loadConfig();
      const { providers, warnings } = await loadProviders();
      const resolved = await resolveProviderKeys(providers);

      const db = openDatabase();
      let lastSyncByProvider: Map<string, string>;
      try {
        const rows = db
          .prepare("SELECT provider, MAX(synced_at) AS synced_at FROM models GROUP BY provider")
          .all() as { provider: string; synced_at: string | null }[];
        lastSyncByProvider = new Map(
          rows
            .filter((row): row is { provider: string; synced_at: string } => row.synced_at !== null)
            .map((row) => [row.provider, row.synced_at]),
        );
      } finally {
        db.close();
      }

      const output = providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        base_url: provider.base_url,
        signup_url: provider.signup_url ?? null,
        description: provider.description ?? null,
        limits: provider.limits ?? null,
        caveats: provider.caveats ?? [],
        key_env: provider.key_env ?? null,
        key_present: resolved.has(provider.id),
        key_source: resolved.get(provider.id)?.source ?? null,
        last_sync: lastSyncByProvider.get(provider.id) ?? null,
        disabled: config.disabled_providers.includes(provider.id),
      }));
      const visible = options.enabled ? output.filter((provider) => !provider.disabled) : output;

      if (options.json) {
        console.log(JSON.stringify({ providers: visible, warnings }, null, 2));
        return;
      }

      for (const warning of warnings) {
        console.warn(`warning: ${warning}`);
      }

      if (visible.length === 0) {
        console.log("No providers configured.");
        return;
      }

      for (const provider of visible) {
        const entry = resolved.get(provider.id);
        const key = entry
          ? `key=${entry.source}`
          : provider.key_env
            ? "key=missing"
            : "key=not-required";
        const sync = provider.last_sync ? `last_sync=${provider.last_sync}` : "last_sync=never";
        const signup = provider.signup_url ? `signup=${provider.signup_url}` : "";
        const disabled = provider.disabled ? "[disabled]" : "";
        console.log(
          [provider.id, provider.name, key, sync, signup, disabled].filter(Boolean).join("  "),
        );
      }
    });
}

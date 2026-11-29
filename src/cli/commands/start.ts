import type { DatabaseSync } from "node:sqlite";
import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { startGateway } from "../../gateway/server";
import { warnLegacyKeyFile } from "../../keys/key-file";
import { resolveProviderKeys } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import type { Provider } from "../../registry/schema";
import { openDatabase } from "../../store/db";
import { listModels } from "../../store/models";
import { pruneUsage } from "../../store/usage";
import { syncProvider } from "../../sync/sync-provider";
import { BadArgumentsError } from "../../util/errors";
import { displayHost } from "../../util/net";

interface StartOptions {
  port?: string;
  bind?: string;
}

export interface SyncForStartupOptions {
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

/**
 * Sync every provider that has credentials (or needs none). Providers that
 * declare a key environment variable but have no resolved key are skipped so
 * first-run startup does not emit a wall of 401 warnings.
 */
export async function syncProvidersForStartup(
  db: DatabaseSync,
  providers: Provider[],
  providerKeys: Map<string, string>,
  options: SyncForStartupOptions = {},
): Promise<void> {
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;

  for (const provider of providers) {
    const apiKey = providerKeys.get(provider.id);
    if (!apiKey && provider.key_env) {
      log(`${provider.id}: skipped (no key)`);
      continue;
    }
    const result = await syncProvider(db, provider, { apiKey });
    if (result.ok) {
      log(`${provider.id}: ${result.free_models} free / ${result.total_models} models`);
    } else {
      warn(`warning: ${provider.id} sync failed: ${result.error}`);
    }
  }
}

export function syncIntervalMs(hours: number): number {
  return Math.max(1, Math.round(hours * 60 * 60 * 1000));
}

export function startSyncLoop(intervalHours: number, sync: () => Promise<void>): NodeJS.Timeout {
  const timer = setInterval(() => {
    void sync().catch((error) => {
      console.warn(
        `warning: scheduled sync failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }, syncIntervalMs(intervalHours));
  timer.unref();
  return timer;
}

export function startCommand(): Command {
  return new Command("start")
    .description("Start the local OpenAI-compatible gateway")
    .option("--port <port>", "override the configured port")
    .option("--bind <address>", "override the configured bind address")
    .action(async (options: StartOptions) => {
      const config = await loadConfig();
      const port = options.port ? Number(options.port) : config.port;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new BadArgumentsError(`Invalid port "${options.port}".`);
      }

      const bind = options.bind ?? config.bind;
      if (bind !== "127.0.0.1" && bind !== "localhost" && bind !== "::1") {
        console.warn(
          `warning: binding to ${bind} exposes the gateway beyond this machine; the token is still required.`,
        );
      }

      const { providers, warnings } = await loadProviders();
      for (const warning of warnings) {
        console.warn(`warning: ${warning}`);
      }

      await warnLegacyKeyFile();
      const resolved = await resolveProviderKeys(providers);
      const providerKeys = new Map(
        [...resolved].map(([providerId, entry]) => [providerId, entry.key]),
      );

      const db = openDatabase();
      try {
        pruneUsage(db, config.usage_retention_days);
      } catch {
        // Retention pruning failure must not block gateway startup.
      }
      let cachedCount = listModels(db).length;
      if (cachedCount === 0) {
        console.log("Cache is empty; syncing providers...");
        await syncProvidersForStartup(db, providers, providerKeys);
        cachedCount = listModels(db).length;
      }

      if (cachedCount === 0) {
        console.warn(
          "warning: no free models cached. Set a provider key and run `freerouter sync`.",
        );
      }

      const server = startGateway({
        config: { ...config, port, bind },
        providers,
        db,
        providerKeys,
        port,
        hostname: bind,
        onListening: (info) => {
          console.log(
            `FreeRouter gateway listening on http://${displayHost(bind)}:${info.port}/v1`,
          );
          console.log("Run `freerouter env` to print client settings.");
        },
      });

      const syncTimer = startSyncLoop(config.sync_interval_hours, async () => {
        await syncProvidersForStartup(db, providers, providerKeys, {
          log: () => {},
          warn: console.warn,
        });
      });

      let shuttingDown = false;
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        clearInterval(syncTimer);
        if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        server.close(() => {
          db.close();
          process.exit(0);
        });
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);

      server.on("error", (error) => {
        clearInterval(syncTimer);
        console.error(`error: ${error.message}`);
        db.close();
        process.exitCode = 1;
      });
    });
}

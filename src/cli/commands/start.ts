import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { startGateway } from "../../gateway/server";
import { resolveProviderKeys } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import { openDatabase } from "../../store/db";
import { listModels } from "../../store/models";
import { syncProvider } from "../../sync/sync-provider";
import { BadArgumentsError } from "../../util/errors";
import { displayHost } from "../../util/net";

interface StartOptions {
  port?: string;
  bind?: string;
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

      const resolved = await resolveProviderKeys(providers);
      const providerKeys = new Map(
        [...resolved].map(([providerId, entry]) => [providerId, entry.key]),
      );

      const db = openDatabase();
      if (listModels(db).length === 0) {
        console.log("Cache is empty; syncing providers...");
        for (const provider of providers) {
          const apiKey = providerKeys.get(provider.id);
          const result = await syncProvider(db, provider, { apiKey });
          if (result.ok) {
            console.log(
              `${provider.id}: ${result.free_models} free / ${result.total_models} models`,
            );
          } else {
            console.warn(`warning: ${provider.id} sync failed: ${result.error}`);
          }
        }
      }

      if (listModels(db).length === 0) {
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

      const shutdown = () => {
        server.close(() => {
          db.close();
          process.exit(0);
        });
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);

      server.on("error", (error) => {
        console.error(`error: ${error.message}`);
        db.close();
        process.exitCode = 1;
      });
    });
}

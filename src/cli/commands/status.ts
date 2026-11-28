import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { getActiveCooldowns } from "../../store/cooldowns";
import { openDatabase } from "../../store/db";
import { getUsageStats } from "../../store/usage";
import { hostForUrl, probeHost } from "../../util/net";

export function statusCommand(): Command {
  return new Command("status")
    .description("Show gateway and routing status")
    .option("--json", "print machine-readable output")
    .action(async (options: { json?: boolean }) => {
      const config = await loadConfig();
      const db = openDatabase();
      const status = {
        running: await isRunning(config.bind, config.port),
        bind: config.bind,
        port: config.port,
        default_model: config.default_model ?? null,
        chain: config.chain,
        routes: Object.keys(config.routes),
        fallback: config.fallback,
        cooldowns: getActiveCooldowns(db),
        usage: getUsageStats(db, 1),
      };
      db.close();
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }

      const address = `http://${hostForUrl(config.bind)}:${config.port}`;
      console.log(`Gateway: ${status.running ? `running at ${address}` : `stopped (${address})`}`);
      console.log(`Default model: ${status.default_model ?? "(unset)"}`);
      console.log(
        `Fallback chain: ${status.chain.length > 0 ? status.chain.join(" -> ") : "(empty)"}`,
      );
      console.log(
        `Custom routes: ${status.routes.length > 0 ? status.routes.join(", ") : "(none)"}`,
      );
      console.log(`Explicit-model fallback: ${status.fallback ? "enabled" : "disabled"}`);
      console.log(`Requests (last hour): ${status.usage.requests}`);
      const rate = `${(status.usage.error_rate * 100).toFixed(1)}%`;
      console.log(`Errors (last hour): ${status.usage.errors} (${rate})`);
      if (status.cooldowns.length === 0) {
        console.log("Cooldowns: none");
      } else {
        console.log("Cooldowns:");
        for (const cooldown of status.cooldowns) {
          console.log(
            `  ${cooldown.provider}/${cooldown.model_id}: until ${cooldown.until_ts} (${cooldown.reason})`,
          );
        }
      }
      if (status.usage.recent_errors.length > 0) {
        console.log("Recent errors:");
        for (const error of status.usage.recent_errors) {
          console.log(`  ${error.ts}  ${error.provider}/${error.model_id}  HTTP ${error.status}`);
        }
      }
    });
}

async function isRunning(bind: string, port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://${hostForUrl(probeHost(bind))}:${port}/health`, {
      signal: AbortSignal.timeout(500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

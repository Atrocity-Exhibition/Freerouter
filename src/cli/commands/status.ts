import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { isModelEnabled } from "../../gateway/resolve";
import { getActiveCooldowns } from "../../store/cooldowns";
import { openDatabase } from "../../store/db";
import { listModels } from "../../store/models";
import { getUsageReport, getUsageStats } from "../../store/usage";
import { hostForUrl, probeHost } from "../../util/net";

export function statusCommand(): Command {
  return new Command("status")
    .description("Show gateway and routing status")
    .option("--json", "print machine-readable output")
    .action(async (options: { json?: boolean }) => {
      const config = await loadConfig();
      const db = openDatabase();
      const autoDisabled = new Set(config.auto_disabled);
      const autoActiveCount = listModels(db).filter((row) => {
        const canonical = `${row.provider}/${row.model_id}`;
        return isModelEnabled(config, canonical) && !autoDisabled.has(canonical);
      }).length;
      const status = {
        running: await isRunning(config.bind, config.port),
        bind: config.bind,
        port: config.port,
        chain: config.chain,
        auto_disabled: config.auto_disabled,
        auto_strategy: config.auto_strategy,
        routes: Object.keys(config.routes),
        route_strategies: config.route_strategies,
        cooldowns: getActiveCooldowns(db),
        usage: getUsageStats(db, 1),
        usage_totals: getUsageReport(db, { by: "model" }).totals,
      };
      db.close();
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }

      const address = `http://${hostForUrl(config.bind)}:${config.port}`;
      console.log(`Gateway: ${status.running ? `running at ${address}` : `stopped (${address})`}`);
      const autoSummary = [
        `strategy=${status.auto_strategy}`,
        status.chain.length > 0
          ? `${autoActiveCount} active (${status.chain.join(" -> ")} first)`
          : `${autoActiveCount} active`,
        status.auto_disabled.length > 0 ? `${status.auto_disabled.length} excluded` : undefined,
      ]
        .filter((part): part is string => part !== undefined)
        .join(", ");
      console.log(`Auto route (free/auto): ${autoSummary}`);
      console.log(
        `Custom routes: ${
          status.routes.length > 0
            ? status.routes
                .map((name) => {
                  const strat = status.route_strategies[name] ?? "priority";
                  return strat === "priority" ? name : `${name} (${strat})`;
                })
                .join(", ")
            : "(none)"
        }`,
      );
      console.log(`Requests (last hour): ${status.usage.requests}`);
      const rate = `${(status.usage.error_rate * 100).toFixed(1)}%`;
      console.log(`Errors (last hour): ${status.usage.errors} (${rate})`);
      const totals = status.usage_totals;
      const reqLabel = totals.requests === 1 ? "req" : "reqs";
      const totalErrPct = `${(totals.error_rate * 100).toFixed(1)}%`;
      const avgLat = totals.avg_latency_ms === null ? "-" : `${totals.avg_latency_ms}ms`;
      const estMarker = totals.estimated ? "*" : "";
      const estNote = totals.estimated ? " (estimated)" : "";
      console.log(
        `Usage totals: ${totals.requests} ${reqLabel}, ${totals.tokens_in.toLocaleString("en-US")} in, ${totals.tokens_out.toLocaleString("en-US")} out${estMarker}, ${totalErrPct} err, ${avgLat} avg${estNote}`,
      );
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

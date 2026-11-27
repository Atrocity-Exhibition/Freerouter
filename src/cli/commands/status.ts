import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { getActiveCooldowns } from "../../store/cooldowns";
import { openDatabase } from "../../store/db";
import { getUsageStats } from "../../store/usage";

export function statusCommand(): Command {
  return new Command("status")
    .description("Show gateway and routing status")
    .option("--json", "print machine-readable output")
    .action(async (options: { json?: boolean }) => {
      const config = await loadConfig();
      const db = openDatabase();
      const status = {
        running: await isRunning(config.port),
        cooldowns: getActiveCooldowns(db),
        usage: getUsageStats(db, 1),
      };
      db.close();
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(`Gateway: ${status.running ? "running" : "stopped"}`);
        console.log(`Requests (last hour): ${status.usage.requests}`);
        console.log(`Errors (last hour): ${status.usage.errors}`);
        for (const cooldown of status.cooldowns) {
          console.log(`${cooldown.provider}/${cooldown.model_id}: until ${cooldown.until_ts}`);
        }
      }
    });
}

async function isRunning(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

import { Command } from "commander";
import { loadConfig, writeConfig } from "../../config/load";
import { resolveModel } from "../../gateway/resolve";
import { loadProviders } from "../../registry/load";
import { getActiveCooldowns } from "../../store/cooldowns";
import { openDatabase } from "../../store/db";
import { FreerouterError } from "../../util/errors";

export function chainCommand(): Command {
  const command = new Command("chain").description("Manage fallback model chain");
  command
    .command("set")
    .description("Set fallback models")
    .argument("<models...>", "models as provider/model")
    .action(async (models: string[]) => {
      const config = await loadConfig();
      const { providers } = await loadProviders();
      const db = openDatabase();
      try {
        for (const model of models) {
          if (model === "free/auto" || model === "free/default" || !model.includes("/")) {
            throw new FreerouterError(
              `Chain entries must be provider/model values: "${model}".`,
              2,
            );
          }
          const result = resolveModel(db, providers, config, model);
          if (!result.ok) throw new FreerouterError(result.message, 2);
        }
      } finally {
        db.close();
      }
      await writeConfig({ ...config, chain: models });
      console.log(`Fallback chain set to ${models.join(" -> ")}`);
    });
  command
    .command("show")
    .description("Show fallback chain")
    .option("--json", "print machine-readable output")
    .action(async (options: { json?: boolean }) => {
      const config = await loadConfig();
      const db = openDatabase();
      const cooldowns = getActiveCooldowns(db);
      db.close();
      const entries = config.chain.map((model) => {
        const slash = model.indexOf("/");
        const cooldown = cooldowns.find(
          (entry) =>
            entry.provider === model.slice(0, slash) && entry.model_id === model.slice(slash + 1),
        );
        return { model, cooling_down: Boolean(cooldown), until: cooldown?.until_ts };
      });
      if (options.json) {
        console.log(JSON.stringify({ chain: entries }, null, 2));
      } else {
        for (const entry of entries) {
          console.log(
            `${entry.model}${entry.cooling_down ? ` (cooldown until ${entry.until})` : ""}`,
          );
        }
      }
    });
  command
    .command("clear")
    .description("Clear fallback chain")
    .action(async () => {
      const config = await loadConfig();
      await writeConfig({ ...config, chain: [] });
      console.log("Fallback chain cleared");
    });
  return command;
}

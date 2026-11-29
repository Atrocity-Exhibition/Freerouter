import { Command } from "commander";
import { loadConfig, writeConfig } from "../../config/load";
import { isCanonicalModelId, resolveModel } from "../../gateway/resolve";
import { loadProviders } from "../../registry/load";
import { getActiveCooldowns } from "../../store/cooldowns";
import { openDatabase } from "../../store/db";
import { FreerouterError } from "../../util/errors";

export function chainCommand(): Command {
  const command = new Command("chain").description("Manage free/auto priority order");
  command
    .command("set")
    .description("Set prioritized models for free/auto")
    .argument("<models...>", "models as provider/model")
    .action(async (models: string[]) => {
      const config = await loadConfig();
      const { providers } = await loadProviders();
      const db = openDatabase();
      try {
        for (const model of models) {
          if (!isCanonicalModelId(model)) {
            throw new FreerouterError(
              `Chain entries must be provider/model values, not aliases: "${model}".`,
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
      console.log(`Auto route set to ${models.join(" -> ")}`);
    });
  command
    .command("show")
    .description("Show the free/auto priority list")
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
    .description("Reset the free/auto priority list to default order")
    .action(async () => {
      const config = await loadConfig();
      await writeConfig({ ...config, chain: [] });
      console.log("Auto route cleared");
    });
  return command;
}

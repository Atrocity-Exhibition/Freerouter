import { Command } from "commander";
import { loadConfig, writeConfig } from "../../config/load";
import { isCanonicalModelId, resolveModel } from "../../gateway/resolve";
import { loadProviders } from "../../registry/load";
import { openDatabase } from "../../store/db";
import { FreerouterError } from "../../util/errors";

export function useCommand(): Command {
  return new Command("use")
    .description("Set the primary model for free/auto")
    .argument("<model>", "model as provider/model")
    .option("--json", "print machine-readable output")
    .action(async (requested: string, options: { json?: boolean }) => {
      if (!isCanonicalModelId(requested)) {
        throw new FreerouterError(
          `Primary model must be a provider/model value, not an alias: "${requested}".`,
          2,
        );
      }
      const config = await loadConfig();
      const { providers } = await loadProviders();
      const db = openDatabase();
      let resolved: ReturnType<typeof resolveModel>;
      try {
        resolved = resolveModel(db, providers, config, requested);
      } finally {
        db.close();
      }

      if (!resolved.ok) {
        throw new FreerouterError(resolved.message);
      }

      const updated = {
        ...config,
        chain: [
          resolved.value.canonical,
          ...config.chain.filter((m) => m !== resolved.value.canonical),
        ],
      };
      await writeConfig(updated);

      if (options.json) {
        console.log(JSON.stringify({ chain: updated.chain }, null, 2));
        return;
      }
      console.log(`Primary model set to ${resolved.value.canonical} (free/auto)`);
    });
}

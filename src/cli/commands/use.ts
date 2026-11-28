import { Command } from "commander";
import { loadConfig, writeConfig } from "../../config/load";
import { isCanonicalModelId, resolveModel } from "../../gateway/resolve";
import { loadProviders } from "../../registry/load";
import { openDatabase } from "../../store/db";
import { FreerouterError } from "../../util/errors";

export function useCommand(): Command {
  return new Command("use")
    .description("Set the default model")
    .argument("<model>", "model as provider/model")
    .option("--json", "print machine-readable output")
    .action(async (requested: string, options: { json?: boolean }) => {
      if (!isCanonicalModelId(requested)) {
        throw new FreerouterError(
          `Default model must be a provider/model value, not an alias: "${requested}".`,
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

      const updated = { ...config, default_model: resolved.value.canonical };
      await writeConfig(updated);

      if (options.json) {
        console.log(JSON.stringify({ default_model: updated.default_model }, null, 2));
        return;
      }
      console.log(`Default model set to ${updated.default_model}`);
    });
}

import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { warnLegacyKeyFile } from "../../keys/key-file";
import { promptSecret } from "../../keys/prompt";
import {
  deleteStoredKey,
  maskKey,
  prepareKeyStorage,
  readStoredKeys,
  setPreparedKey,
} from "../../keys/store";
import { loadProviders } from "../../registry/load";
import { BadArgumentsError } from "../../util/errors";

export function keyCommand(): Command {
  const key = new Command("key").description("Manage provider API keys");

  key.addCommand(
    new Command("set")
      .description("Store a provider API key")
      .argument("<provider>", "provider id")
      .action(async (providerId: string) => {
        await loadConfig();
        await warnLegacyKeyFile();
        const { providers } = await loadProviders();
        const provider = providers.find((entry) => entry.id === providerId);
        if (!provider) {
          throw new BadArgumentsError(
            `Unknown provider "${providerId}". Run \`freerouter providers\` to list providers.`,
          );
        }

        const plan = await prepareKeyStorage();
        const secret = (await promptSecret(`API key for ${provider.id}`)).trim();
        if (secret.length === 0) {
          throw new BadArgumentsError("API key cannot be empty.");
        }

        const storage = await setPreparedKey(plan, provider.id, secret);
        const where = storage === "keychain" ? "the OS keychain" : "the local key file";
        console.log(`Saved key for ${provider.id} in ${where}.`);
      }),
  );

  key.addCommand(
    new Command("rm")
      .description("Remove a stored provider API key")
      .argument("<provider>", "provider id")
      .action(async (providerId: string) => {
        await loadConfig();
        await warnLegacyKeyFile();
        const result = await deleteStoredKey(providerId);
        if (!result.keychain && !result.file) {
          console.log(`No stored key for ${providerId}.`);
          return;
        }
        console.log(`Removed stored key for ${providerId}.`);
      }),
  );

  key.addCommand(
    new Command("list")
      .description("List stored provider API keys")
      .option("--json", "print machine-readable output")
      .action(async (options: { json?: boolean }) => {
        await loadConfig();
        await warnLegacyKeyFile();
        const { providers } = await loadProviders();
        const stored = await readStoredKeys(providers.map((provider) => provider.id));

        const rows: { provider: string; masked: string; source: string }[] = [];
        for (const provider of providers) {
          const entry = stored.get(provider.id);
          if (entry) {
            rows.push({
              provider: provider.id,
              masked: maskKey(entry.key),
              source: entry.source,
            });
          }
        }

        if (options.json) {
          console.log(JSON.stringify({ keys: rows }, null, 2));
          return;
        }
        if (rows.length === 0) {
          console.log("No stored provider keys.");
          return;
        }
        for (const row of rows) {
          console.log(`${row.provider}  ${row.masked}  ${row.source}`);
        }
      }),
  );

  return key;
}

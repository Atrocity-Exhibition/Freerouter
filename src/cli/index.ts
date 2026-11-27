import { Command, CommanderError } from "commander";
import { FreerouterError } from "../util/errors";
import { VERSION } from "../version";
import { envCommand } from "./commands/env";
import { initCommand } from "./commands/init";
import { keyCommand } from "./commands/key";
import { modelsCommand } from "./commands/models";
import { providersCommand } from "./commands/providers";
import { startCommand } from "./commands/start";
import { syncCommand } from "./commands/sync";
import { testCommand } from "./commands/test";
import { useCommand } from "./commands/use";

export async function main(argv: string[] = process.argv): Promise<void> {
  const program = new Command();
  program
    .name("freerouter")
    .description("Local OpenAI-compatible gateway for free models")
    .version(VERSION)
    .exitOverride();

  program.addCommand(initCommand());
  program.addCommand(keyCommand());
  program.addCommand(providersCommand());
  program.addCommand(syncCommand());
  program.addCommand(modelsCommand());
  program.addCommand(startCommand());
  program.addCommand(envCommand());
  program.addCommand(useCommand());
  program.addCommand(testCommand());

  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) {
        return;
      }
      process.exitCode = error.code.startsWith("commander.") ? 2 : 1;
      return;
    }
    if (error instanceof FreerouterError) {
      console.error(`error: ${error.message}`);
      process.exitCode = error.exitCode;
      return;
    }
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

await main();

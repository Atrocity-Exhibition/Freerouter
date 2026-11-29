import { Command, CommanderError } from "commander";
import { FreerouterError } from "../util/errors";
import { VERSION } from "../version";
import { chainCommand } from "./commands/chain";
import { envCommand } from "./commands/env";
import { initCommand } from "./commands/init";
import { keyCommand } from "./commands/key";
import { modelsCommand } from "./commands/models";
import { providersCommand } from "./commands/providers";
import { setupCommand } from "./commands/setup";
import { startCommand } from "./commands/start";
import { statusCommand } from "./commands/status";
import { syncCommand } from "./commands/sync";
import { testCommand } from "./commands/test";
import { tokenCommand } from "./commands/token";
import { uninstallCommand } from "./commands/uninstall";
import { updateCommand } from "./commands/update";
import { usageCommand } from "./commands/usage";
import { useCommand } from "./commands/use";

export async function main(argv: string[] = process.argv): Promise<void> {
  const program = new Command();
  program
    .name("freerouter")
    .description("Local OpenAI-compatible gateway for free models")
    .version(VERSION)
    .exitOverride();

  program.addCommand(initCommand());
  program.addCommand(setupCommand());
  program.addCommand(keyCommand());
  program.addCommand(providersCommand());
  program.addCommand(syncCommand());
  program.addCommand(modelsCommand());
  program.addCommand(startCommand());
  program.addCommand(envCommand());
  program.addCommand(useCommand());
  program.addCommand(testCommand());
  program.addCommand(chainCommand());
  program.addCommand(tokenCommand());
  program.addCommand(statusCommand());
  program.addCommand(usageCommand());
  program.addCommand(updateCommand());
  program.addCommand(uninstallCommand());

  program.addHelpText(
    "after",
    "\nRun `freerouter setup` to configure providers and keys interactively.",
  );

  try {
    // Bare `freerouter` in a terminal drops straight into the setup wizard;
    // non-interactive invocations keep the usual help output.
    const noArgs = argv.length <= 2;
    if (noArgs && process.stdin.isTTY && process.stdout.isTTY) {
      await program.parseAsync([argv[0] ?? "node", argv[1] ?? "freerouter", "setup"]);
      return;
    }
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

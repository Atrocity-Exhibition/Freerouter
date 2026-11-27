import { Command } from "commander";
import { initConfig } from "../../config/load";
import { configPath, freerouterHome } from "../../config/paths";

export function initCommand(): Command {
  return new Command("init")
    .description("Create the FreeRouter config and data directories")
    .option("--json", "print machine-readable output")
    .action(async (options: { json?: boolean }) => {
      const { created } = await initConfig();

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              created,
              home: freerouterHome(),
              config: configPath(),
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(
        created
          ? `Initialized FreeRouter at ${freerouterHome()}`
          : `FreeRouter is already initialized at ${freerouterHome()}`,
      );
      console.log(`Config: ${configPath()}`);
      console.log("Next: set a provider key, then run `freerouter sync`.");
    });
}

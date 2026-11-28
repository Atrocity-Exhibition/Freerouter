import { Command } from "commander";
import { loadConfig, writeConfig } from "../../config/load";
import { generateGatewayToken } from "../../config/schema";

export function tokenCommand(): Command {
  const command = new Command("token").description("Manage the gateway token");
  command
    .command("rotate")
    .description("Generate a new gateway token")
    .option("--json", "print machine-readable output")
    .action(async (options: { json?: boolean }) => {
      const config = await loadConfig();
      const gateway_token = generateGatewayToken();
      await writeConfig({ ...config, gateway_token });
      if (options.json) console.log(JSON.stringify({ gateway_token }, null, 2));
      else
        console.log(
          `Gateway token rotated: ${gateway_token}\nRestart \`freerouter start\` if it is running to use the new token.`,
        );
    });
  return command;
}

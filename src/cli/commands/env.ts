import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { BadArgumentsError } from "../../util/errors";
import { displayHost } from "../../util/net";

export function envCommand(): Command {
  return new Command("env")
    .description("Print OpenAI client settings for the gateway")
    .option("--format <format>", "output format: openai or json", "openai")
    .action(async (options: { format: string }) => {
      const config = await loadConfig();
      const baseUrl = `http://${displayHost(config.bind)}:${config.port}/v1`;

      if (options.format === "json") {
        console.log(
          JSON.stringify(
            {
              base_url: baseUrl,
              api_key: config.gateway_token,
            },
            null,
            2,
          ),
        );
        return;
      }

      if (options.format !== "openai") {
        throw new BadArgumentsError(`Unknown format "${options.format}". Use "openai" or "json".`);
      }

      console.log(`OPENAI_BASE_URL=${baseUrl}`);
      console.log(`OPENAI_API_KEY=${config.gateway_token}`);
    });
}

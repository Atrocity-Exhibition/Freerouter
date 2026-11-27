import { Command } from "commander";
import { loadConfig } from "../../config/load";
import { forwardChatCompletion, UpstreamTimeoutError } from "../../gateway/chat";
import { resolveModel } from "../../gateway/resolve";
import { resolveProviderKeys } from "../../keys/store";
import { loadProviders } from "../../registry/load";
import { openDatabase } from "../../store/db";
import { errorMessage, FreerouterError, MissingKeyError } from "../../util/errors";

interface TestOptions {
  prompt: string;
  json?: boolean;
}

export function testCommand(): Command {
  return new Command("test")
    .description("Send a one-line prompt through the gateway path")
    .argument("<model>", "model as provider/model")
    .option("--prompt <text>", "prompt to send", "Reply with exactly: ok")
    .option("--json", "print machine-readable output")
    .action(async (requested: string, options: TestOptions) => {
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

      const { provider, model, canonical } = resolved.value;
      const keys = await resolveProviderKeys([provider], { allowPrompt: !options.json });
      const apiKey = keys.get(provider.id)?.key;
      if (!apiKey) {
        throw new MissingKeyError(provider.id, provider.key_env);
      }

      const started = Date.now();
      let response: Response;
      try {
        const result = await forwardChatCompletion({
          provider,
          modelId: model.model_id,
          body: {
            model: canonical,
            messages: [{ role: "user", content: options.prompt }],
            stream: false,
          },
          apiKey,
          timeoutMs: config.request_timeout_ms,
        });
        response = result.response;
      } catch (error) {
        if (error instanceof UpstreamTimeoutError) {
          throw new FreerouterError(`Request to ${canonical} timed out.`);
        }
        throw new FreerouterError(`Request to ${canonical} failed: ${errorMessage(error)}`);
      }

      const latency = Date.now() - started;
      const text = await response.text();
      if (!response.ok) {
        throw new FreerouterError(
          `Provider returned HTTP ${response.status}: ${truncate(text, 300)}`,
        );
      }

      const reply = extractReply(text);
      if (options.json) {
        console.log(JSON.stringify({ model: canonical, latency_ms: latency, reply }, null, 2));
        return;
      }

      console.log(`${canonical}  ${latency}ms`);
      console.log(reply);
    });
}

function extractReply(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const content = parsed.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : text;
  } catch {
    return text;
  }
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...`;
}

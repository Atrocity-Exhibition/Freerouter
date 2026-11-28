import { mkdir, readFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
import { atomicWriteFile } from "../util/atomic-write";
import { ConfigNotFoundError } from "../util/errors";
import { configPath, freerouterHome, logsDir, providersDir } from "./paths";
import { type Config, configSchema, createDefaultConfig } from "./schema";

export async function loadConfig(): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(configPath(), "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new ConfigNotFoundError();
    }
    throw error;
  }
  return configSchema.parse(parse(raw));
}

export async function writeConfig(config: Config): Promise<void> {
  const validated = configSchema.parse(config);
  await atomicWriteFile(configPath(), stringify(validated));
}

export interface InitResult {
  config: Config;
  created: boolean;
}

export async function initConfig(): Promise<InitResult> {
  await mkdir(freerouterHome(), { recursive: true });
  await mkdir(providersDir(), { recursive: true });
  await mkdir(logsDir(), { recursive: true });

  try {
    const config = await loadConfig();
    return { config, created: false };
  } catch (error) {
    if (!(error instanceof ConfigNotFoundError)) {
      throw error;
    }
    const config = createDefaultConfig();
    await writeConfig(config);
    return { config, created: true };
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

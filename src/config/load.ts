import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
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
  const home = freerouterHome();
  const target = configPath();
  const tmpPath = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  await mkdir(home, { recursive: true });
  try {
    await writeFile(tmpPath, stringify(validated), { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, target);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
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

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { providersDir } from "../config/paths";
import { errorMessage } from "../util/errors";
import { type Provider, providerSchema } from "./schema";

export interface LoadProvidersOptions {
  shippedDir?: string;
  userDir?: string;
}

export interface LoadProvidersResult {
  providers: Provider[];
  warnings: string[];
}

export interface LoadProviderSourcesResult extends LoadProvidersResult {
  shippedIds: Set<string>;
  userIds: Set<string>;
}

export function defaultShippedProvidersDir(): string {
  const candidates = [
    join(import.meta.dirname, "..", "providers"),
    join(import.meta.dirname, "..", "..", "providers"),
    join(process.cwd(), "providers"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? join(process.cwd(), "providers");
}

export async function loadProviders(
  options: LoadProvidersOptions = {},
): Promise<LoadProvidersResult> {
  const { providers, warnings } = await loadProviderSources(options);
  return { providers, warnings };
}

export async function loadProviderSources(
  options: LoadProvidersOptions = {},
): Promise<LoadProviderSourcesResult> {
  const shippedDir = options.shippedDir ?? defaultShippedProvidersDir();
  const userDir = options.userDir ?? providersDir();
  const warnings: string[] = [];
  const byId = new Map<string, Provider>();
  const shippedIds = new Set<string>();
  const userIds = new Set<string>();

  await loadDirectory(shippedDir, byId, shippedIds, warnings, "shipped");
  await loadDirectory(userDir, byId, userIds, warnings, "user");

  return {
    providers: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)),
    warnings,
    shippedIds,
    userIds,
  };
}

async function loadDirectory(
  dir: string,
  byId: Map<string, Provider>,
  ids: Set<string>,
  warnings: string[],
  source: "shipped" | "user",
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (isEnoent(error)) {
      return;
    }
    throw error;
  }

  for (const entry of entries.sort()) {
    if (!entry.endsWith(".yaml") && !entry.endsWith(".yml")) {
      continue;
    }
    const path = join(dir, entry);
    try {
      const parsed = providerSchema.parse(parse(await readFile(path, "utf8")));
      byId.set(parsed.id, parsed);
      ids.add(parsed.id);
    } catch (error) {
      warnings.push(`Skipping ${source} provider file ${path}: ${errorMessage(error)}`);
    }
  }
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

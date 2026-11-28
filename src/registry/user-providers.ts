import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { providersDir } from "../config/paths";
import { atomicWriteFile } from "../util/atomic-write";
import { errorMessage } from "../util/errors";
import { listProviderYamlFiles } from "./provider-files";
import { type Provider, providerSchema } from "./schema";

export const RESERVED_PROVIDER_IDS = new Set(["free", "freerouter"]);

export function validateNewProviderId(id: string): string | undefined {
  const trimmed = id.trim();
  if (RESERVED_PROVIDER_IDS.has(trimmed)) {
    return `Provider id "${trimmed}" is reserved.`;
  }
  const parsed = providerSchema.shape.id.safeParse(trimmed);
  if (!parsed.success) {
    return parsed.error.issues[0]?.message ?? "Invalid provider id.";
  }
  return undefined;
}

export async function writeUserProvider(
  provider: Provider,
  userDir: string = providersDir(),
): Promise<string> {
  const parsed = providerSchema.parse(provider);
  if (RESERVED_PROVIDER_IDS.has(parsed.id)) {
    throw new Error(`Provider id "${parsed.id}" is reserved.`);
  }

  const target = join(userDir, `${parsed.id}.yaml`);
  await atomicWriteFile(target, stringify(parsed));
  return target;
}

export async function findUserProviderFiles(
  providerId: string,
  userDir: string = providersDir(),
): Promise<{ files: string[]; warnings: string[] }> {
  const files: string[] = [];
  const warnings: string[] = [];
  for (const filePath of await listProviderYamlFiles(userDir)) {
    try {
      const parsed = parse(await readFile(filePath, "utf8")) as unknown;
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "id" in parsed &&
        parsed.id === providerId
      ) {
        files.push(filePath);
      }
    } catch (error) {
      warnings.push(`Skipping malformed user provider file ${filePath}: ${errorMessage(error)}`);
    }
  }
  return { files, warnings };
}

export async function deleteUserProviderFiles(
  providerId: string,
  userDir: string = providersDir(),
): Promise<{ deleted: string[]; warnings: string[] }> {
  const { files, warnings } = await findUserProviderFiles(providerId, userDir);
  const deleted: string[] = [];
  for (const filePath of files) {
    await rm(filePath);
    deleted.push(filePath);
  }
  return { deleted, warnings };
}

export async function listUserProviderIds(userDir: string = providersDir()): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const filePath of await listProviderYamlFiles(userDir)) {
    try {
      const parsed = providerSchema.safeParse(parse(await readFile(filePath, "utf8")));
      if (parsed.success) {
        ids.add(parsed.data.id);
      }
    } catch {
      // Skip malformed YAML files.
    }
  }
  return ids;
}

import { readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * List provider YAML files in a directory, sorted for deterministic override
 * precedence. A missing directory yields an empty list rather than throwing.
 */
export async function listProviderYamlFiles(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return entries
    .filter((entry) => entry.endsWith(".yaml") || entry.endsWith(".yml"))
    .sort()
    .map((entry) => join(dir, entry));
}

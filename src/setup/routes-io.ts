import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { freerouterHome } from "../config/paths";
import {
  type Config,
  type RoutingStrategy,
  routeNameSchema,
  routingStrategySchema,
} from "../config/schema";
import { atomicWriteFile } from "../util/atomic-write";
import { FreerouterError } from "../util/errors";

/**
 * Portable routing snapshot used by setup import/export. `auto` is the
 * `free/auto` list; `routes` holds the custom `freerouter/<name>` lists.
 * All fields are optional on import so a file can contain only custom routes.
 */
export const routesFileSchema = z.object({
  auto: z.array(z.string().min(1)).optional(),
  auto_disabled: z.array(z.string().min(1)).optional(),
  auto_strategy: routingStrategySchema.optional(),
  routes: z.record(routeNameSchema, z.array(z.string().min(1))).optional(),
  route_strategies: z.record(routeNameSchema, routingStrategySchema).optional(),
});

export type RoutesFile = z.infer<typeof routesFileSchema>;

export interface RoutesSnapshot {
  auto: string[];
  auto_disabled: string[];
  auto_strategy: RoutingStrategy;
  routes: Record<string, string[]>;
  route_strategies: Record<string, RoutingStrategy>;
}

export function defaultRoutesPath(): string {
  return join(freerouterHome(), "routes.json");
}

export function resolveUserPath(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") {
    return homedir();
  }
  if (trimmed.startsWith("~/")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function routesSnapshot(
  config: Pick<Config, "chain" | "auto_disabled" | "auto_strategy" | "routes" | "route_strategies">,
): RoutesSnapshot {
  return {
    auto: [...config.chain],
    auto_disabled: [...config.auto_disabled],
    auto_strategy: config.auto_strategy,
    routes: Object.fromEntries(
      Object.entries(config.routes).map(([name, models]) => [name, [...models]]),
    ),
    route_strategies: { ...config.route_strategies },
  };
}

export async function readRoutesFile(path: string): Promise<RoutesFile> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new FreerouterError(`Routes file not found: ${path}`);
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FreerouterError(`Routes file ${path} is not valid JSON.`);
  }

  const result = routesFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new FreerouterError(
      `Routes file ${path} is invalid: ${result.error.issues[0]?.message ?? "unknown error"}`,
    );
  }
  return result.data;
}

export async function writeRoutesFile(path: string, snapshot: RoutesSnapshot): Promise<void> {
  const body = `${JSON.stringify(snapshot, null, 2)}\n`;
  await atomicWriteFile(path, body);
}

/**
 * Merge an imported file into the current routing config. Imported `auto`,
 * `auto_disabled`, and `auto_strategy` replace existing values when present;
 * custom routes and their strategies merge by name.
 */
export function mergeRoutes(
  config: Pick<Config, "chain" | "auto_disabled" | "auto_strategy" | "routes" | "route_strategies">,
  incoming: RoutesFile,
): RoutesSnapshot {
  return {
    auto: incoming.auto ? [...incoming.auto] : [...config.chain],
    auto_disabled: incoming.auto_disabled ? [...incoming.auto_disabled] : [...config.auto_disabled],
    auto_strategy: incoming.auto_strategy ?? config.auto_strategy,
    routes: {
      ...Object.fromEntries(
        Object.entries(config.routes).map(([name, models]) => [name, [...models]]),
      ),
      ...Object.fromEntries(
        Object.entries(incoming.routes ?? {}).map(([name, models]) => [name, [...models]]),
      ),
    },
    route_strategies: {
      ...config.route_strategies,
      ...(incoming.route_strategies ?? {}),
    },
  };
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

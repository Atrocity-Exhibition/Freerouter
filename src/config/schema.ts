import { randomBytes } from "node:crypto";
import { z } from "zod";

export const logLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export const routeNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9._-]+$/, "Route name must contain only letters, digits, ., _, or -.");

export const ROUTING_STRATEGIES = [
  "priority",
  "fill-first",
  "auto",
  "context-optimized",
  "least-used",
  "lkgp",
  "p2c",
  "round-robin",
  "random",
  "strict-random",
] as const;

export const routingStrategySchema = z.enum(ROUTING_STRATEGIES);
export type RoutingStrategy = z.infer<typeof routingStrategySchema>;

export const configSchema = z.object({
  port: z.number().int().min(1).max(65535),
  bind: z.string().min(1),
  gateway_token: z.string().regex(/^fr_[A-Za-z0-9_-]+$/),
  chain: z.array(z.string().min(1)),
  auto_disabled: z.array(z.string().min(1)).default([]),
  auto_strategy: routingStrategySchema.default("priority"),
  disabled_providers: z.array(z.string().min(1)).default([]),
  disabled_models: z.array(z.string().min(1)).default([]),
  routes: z.record(routeNameSchema, z.array(z.string().min(1))).default({}),
  route_strategies: z.record(routeNameSchema, routingStrategySchema).default({}),
  sync_interval_hours: z.number().positive(),
  log_level: logLevelSchema,
  request_timeout_ms: z.number().int().positive(),
  usage_retention_days: z.number().int().positive().default(90),
});

export type Config = z.infer<typeof configSchema>;

export function generateGatewayToken(): string {
  return `fr_${randomBytes(24).toString("base64url")}`;
}

export function createDefaultConfig(): Config {
  return {
    port: 8787,
    bind: "127.0.0.1",
    gateway_token: generateGatewayToken(),
    chain: [],
    auto_disabled: [],
    auto_strategy: "priority",
    disabled_providers: [],
    disabled_models: [],
    routes: {},
    route_strategies: {},
    sync_interval_hours: 6,
    log_level: "info",
    request_timeout_ms: 60_000,
    usage_retention_days: 90,
  };
}

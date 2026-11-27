import { randomBytes } from "node:crypto";
import { z } from "zod";

export const logLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export const routeNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9._-]+$/, "Route name must contain only letters, digits, ., _, or -.");

export const configSchema = z.object({
  port: z.number().int().min(1).max(65535),
  bind: z.string().min(1),
  gateway_token: z.string().regex(/^fr_[A-Za-z0-9_-]+$/),
  default_model: z.string().min(1).optional(),
  chain: z.array(z.string().min(1)),
  disabled_providers: z.array(z.string().min(1)).default([]),
  disabled_models: z.array(z.string().min(1)).default([]),
  routes: z.record(routeNameSchema, z.array(z.string().min(1))).default({}),
  sync_interval_hours: z.number().positive(),
  log_level: logLevelSchema,
  fallback: z.boolean(),
  request_timeout_ms: z.number().int().positive(),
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
    disabled_providers: [],
    disabled_models: [],
    routes: {},
    sync_interval_hours: 6,
    log_level: "info",
    fallback: false,
    request_timeout_ms: 60_000,
  };
}

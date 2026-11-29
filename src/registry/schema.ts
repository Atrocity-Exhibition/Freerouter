import { z } from "zod";

export const authSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("bearer") }),
  z.object({ type: z.literal("header"), header: z.string().min(1) }),
  z.object({ type: z.literal("none") }),
]);

export const freeRuleSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("suffix"), value: z.string().min(1) }),
  z.object({ type: z.literal("prefix"), value: z.string().min(1) }),
  z.object({ type: z.literal("price_zero") }),
  z.object({ type: z.literal("allowlist"), value: z.array(z.string().min(1)).min(1) }),
]);

export const providerSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "id must be lowercase letters, digits, - or _"),
  name: z.string().min(1),
  base_url: z.url(),
  api_style: z.literal("openai"),
  auth: authSchema,
  models_endpoint: z.string().startsWith("/").default("/models"),
  free_rule: freeRuleSchema,
  key_env: z.string().min(1).optional(),
  signup_url: z.url().optional(),
  description: z.string().min(1).optional(),
  limits: z
    .object({
      requests_per_second: z.number().positive().optional(),
      requests_per_minute: z.number().int().positive().optional(),
      requests_per_day: z.number().int().positive().optional(),
      tokens_per_day: z.number().int().positive().optional(),
      note: z.string().min(1).optional(),
      tight_daily_quota: z.boolean().optional(),
    })
    .optional(),
  caveats: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .transform((value) => (typeof value === "string" ? [value] : value))
    .optional(),
  extra_headers: z.record(z.string(), z.string()).optional(),
});

export type Provider = z.infer<typeof providerSchema>;
export type FreeRule = z.infer<typeof freeRuleSchema>;

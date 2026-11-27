import { timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { openAiError } from "./errors";

export function gatewayAuth(token: string): MiddlewareHandler {
  return async (c, next) => {
    const header = c.req.header("authorization");
    const match = header?.match(/^Bearer\s+(.+)$/i);
    const provided = match?.[1];
    if (!provided || !safeEqual(provided, token)) {
      return openAiError(
        c,
        401,
        "invalid_gateway_token",
        "Invalid or missing gateway token.",
        "authentication_error",
      );
    }
    await next();
  };
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

import type { Context } from "hono";

export type OpenAiErrorStatus = 400 | 401 | 404 | 424 | 500 | 502 | 504;
export type OpenAiErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "api_error"
  | "timeout_error";

export function openAiError(
  c: Context,
  status: OpenAiErrorStatus,
  code: string,
  message: string,
  type: OpenAiErrorType = "invalid_request_error",
  details?: Record<string, unknown>,
): Response {
  return c.json(
    {
      error: {
        message,
        type,
        param: null,
        code,
      },
      freerouter: {
        code,
        ...details,
      },
    },
    status,
  );
}

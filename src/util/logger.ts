import { appendFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { logsDir } from "../config/paths";

export interface RequestLog {
  ts?: string;
  requestId?: string;
  method: string;
  path: string;
  model?: string;
  provider?: string;
  status: number;
  latency_ms: number;
}

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

let lastPrunedDay: string | undefined;

export async function logRequest(entry: RequestLog, now = new Date()): Promise<void> {
  const directory = logsDir();
  const day = now.toISOString().slice(0, 10);
  await mkdir(directory, { recursive: true });
  await appendFile(
    join(directory, `${day}.log`),
    `${JSON.stringify({ ts: now.toISOString(), ...entry })}\n`,
    {
      encoding: "utf8",
      mode: 0o600,
    },
  );

  // Pruning only needs to happen once per UTC day, not on every request.
  if (lastPrunedDay === day) {
    return;
  }
  lastPrunedDay = day;
  await pruneLogs(directory, now);
}

async function pruneLogs(directory: string, now: Date): Promise<void> {
  const files = await readdir(directory);
  const cutoff = now.getTime() - RETENTION_MS;
  await Promise.all(
    files
      .filter((file) => /^\d{4}-\d{2}-\d{2}\.log$/.test(file))
      .map(async (file) => {
        const path = join(directory, file);
        try {
          const details = await stat(path);
          if (details.mtimeMs < cutoff) await unlink(path);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            throw error;
          }
        }
      }),
  );
}

/** Test hook: clear the once-per-day pruning marker. */
export function resetLogPruneState(): void {
  lastPrunedDay = undefined;
}

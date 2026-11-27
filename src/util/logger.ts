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

export async function logRequest(entry: RequestLog, now = new Date()): Promise<void> {
  const directory = logsDir();
  await mkdir(directory, { recursive: true });
  const filename = `${now.toISOString().slice(0, 10)}.log`;
  await appendFile(
    join(directory, filename),
    `${JSON.stringify({ ts: now.toISOString(), ...entry })}\n`,
    {
      encoding: "utf8",
      mode: 0o600,
    },
  );
  const files = await readdir(directory);
  const cutoff = now.getTime() - 7 * 24 * 60 * 60 * 1000;
  await Promise.all(
    files
      .filter((file) => /^\d{4}-\d{2}-\d{2}\.log$/.test(file))
      .map(async (file) => {
        const path = join(directory, file);
        const details = await stat(path);
        if (details.mtimeMs < cutoff) await unlink(path);
      }),
  );
}

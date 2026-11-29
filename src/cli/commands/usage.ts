import { Command } from "commander";
import { openDatabase } from "../../store/db";
import {
  getUsageReport,
  parseSinceDuration,
  type UsageAggregateRow,
  type UsageGroupBy,
} from "../../store/usage";
import { BadArgumentsError } from "../../util/errors";

interface UsageCommandOptions {
  since: string;
  by: string;
  json?: boolean;
}

const VALID_GROUPS = new Set<UsageGroupBy>(["model", "provider", "day"]);

export function usageCommand(): Command {
  return new Command("usage")
    .description("Show token usage and request statistics")
    .option("--since <duration>", "lookback window (e.g. 30m, 24h, 7d, 2w, all)", "7d")
    .option("--by <group>", "group results by model, provider, or day", "model")
    .option("--json", "print machine-readable output")
    .action(async (options: UsageCommandOptions) => {
      const byRaw = options.by.trim().toLowerCase() as UsageGroupBy;
      if (!VALID_GROUPS.has(byRaw)) {
        throw new BadArgumentsError(
          `Invalid --by value "${options.by}". Use "model", "provider", or "day".`,
        );
      }

      const sinceMs = parseSinceDuration(options.since);
      const db = openDatabase();
      let report: ReturnType<typeof getUsageReport>;
      try {
        report = getUsageReport(db, {
          sinceMs,
          sinceLabel: options.since.trim().toLowerCase(),
          by: byRaw,
        });
      } finally {
        db.close();
      }

      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      const windowText = report.since === "all" ? "all time" : `last ${report.since}`;
      if (report.rows.length === 0) {
        console.log(`No usage recorded in the ${windowText}.`);
        return;
      }

      console.log(`Usage (${windowText}, by ${report.by}):`);
      const groupTitle =
        report.by === "model" ? "Model" : report.by === "provider" ? "Provider" : "Day";
      const tableRows: Array<Omit<UsageAggregateRow, "aborted" | "avg_ttfb_ms">> = [
        ...report.rows,
        { key: "Total", ...report.totals },
      ];

      const formatted = tableRows.map((row) => ({
        key: row.key,
        requests: row.requests.toLocaleString("en-US"),
        tokensIn: `${row.tokens_in.toLocaleString("en-US")}${row.estimated ? "*" : ""}`,
        tokensOut: `${row.tokens_out.toLocaleString("en-US")}${row.estimated ? "*" : ""}`,
        errorRate: `${(row.error_rate * 100).toFixed(1)}%`,
        avgLatency: row.avg_latency_ms === null ? "-" : `${row.avg_latency_ms}ms`,
      }));

      const widths = {
        key: Math.max(groupTitle.length, ...formatted.map((r) => r.key.length)),
        requests: Math.max("Requests".length, ...formatted.map((r) => r.requests.length)),
        tokensIn: Math.max("Tokens In".length, ...formatted.map((r) => r.tokensIn.length)),
        tokensOut: Math.max("Tokens Out".length, ...formatted.map((r) => r.tokensOut.length)),
        errorRate: Math.max("Error Rate".length, ...formatted.map((r) => r.errorRate.length)),
        avgLatency: Math.max("Avg Latency".length, ...formatted.map((r) => r.avgLatency.length)),
      };

      const formatLine = (cols: {
        key: string;
        requests: string;
        tokensIn: string;
        tokensOut: string;
        errorRate: string;
        avgLatency: string;
      }) =>
        [
          cols.key.padEnd(widths.key),
          cols.requests.padStart(widths.requests),
          cols.tokensIn.padStart(widths.tokensIn),
          cols.tokensOut.padStart(widths.tokensOut),
          cols.errorRate.padStart(widths.errorRate),
          cols.avgLatency.padStart(widths.avgLatency),
        ].join("  ");

      console.log(
        formatLine({
          key: groupTitle,
          requests: "Requests",
          tokensIn: "Tokens In",
          tokensOut: "Tokens Out",
          errorRate: "Error Rate",
          avgLatency: "Avg Latency",
        }),
      );
      for (let i = 0; i < formatted.length; i += 1) {
        const row = formatted[i];
        if (!row) continue;
        if (i === formatted.length - 1) {
          console.log(
            "-".repeat(
              widths.key +
                widths.requests +
                widths.tokensIn +
                widths.tokensOut +
                widths.errorRate +
                widths.avgLatency +
                10,
            ),
          );
        }
        console.log(formatLine(row));
      }

      if (report.totals.estimated) {
        console.log("* includes estimated token counts (character-based fallback)");
      }
    });
}

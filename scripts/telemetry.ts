// Reads Mingle's anonymous usage pings (docs/spec.md 9.6) from Cloudflare Analytics Engine and
// prints the numbers that matter: monthly and daily actives, systems, versions, desktop vs CLI.
//
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/telemetry.ts [--days 30]
//
// The token needs Account | Account Analytics | Read. No dependencies.
//
// Columns, as site/worker.mjs writes them: index1 = monthly anonymous id; blob1 = UTC day,
// blob2 = UTC month, blob3 = version, blob4 = os, blob5 = arch, blob6 = mode.

import { parseArgs } from "node:util";

const DATASET = "mingle_pings";

const { values } = parseArgs({ options: { days: { type: "string", default: "30" } } });
const days = Number(values.days);
if (!Number.isInteger(days) || days < 1 || days > 90) {
  console.error("--days must be a whole number from 1 to 90");
  process.exit(1);
}
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !token) {
  console.error("set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Account Analytics: Read)");
  process.exit(1);
}

type Row = Record<string, string | number>;

async function sql(query: string): Promise<Row[]> {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: `${query} FORMAT JSON`,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Analytics Engine ${response.status}: ${text.slice(0, 500)}`);
  return (JSON.parse(text) as { data: Row[] }).data;
}

function table(title: string, rows: Row[], columns: readonly string[]): void {
  console.log(`\n${title}`);
  if (!rows.length) {
    console.log("  (no pings yet)");
    return;
  }
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  const line = (cells: readonly string[]) =>
    `  ${cells.map((cell, i) => (i === cells.length - 1 ? cell.padStart(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0))).join("  ")}`;
  console.log(line(columns));
  console.log(line(widths.map((w) => "-".repeat(w))));
  for (const row of rows) console.log(line(columns.map((c) => String(row[c] ?? ""))));
}

const month = new Date().toISOString().slice(0, 7);
const recent = `timestamp > NOW() - INTERVAL '${days}' DAY`;
const users = "count(DISTINCT index1)";

const [mau, dau, systems, versions, modes] = await Promise.all([
  sql(`SELECT ${users} AS users FROM ${DATASET} WHERE blob2 = '${month}'`),
  sql(`SELECT blob1 AS day, ${users} AS users FROM ${DATASET} WHERE ${recent} GROUP BY day ORDER BY day DESC`),
  sql(
    `SELECT blob4 AS os, blob5 AS arch, ${users} AS users FROM ${DATASET} WHERE blob2 = '${month}' GROUP BY os, arch ORDER BY users DESC`,
  ),
  sql(
    `SELECT blob3 AS version, ${users} AS users FROM ${DATASET} WHERE blob2 = '${month}' GROUP BY version ORDER BY users DESC`,
  ),
  sql(
    `SELECT blob6 AS mode, ${users} AS users FROM ${DATASET} WHERE blob2 = '${month}' GROUP BY mode ORDER BY users DESC`,
  ),
]);

console.log(`Mingle usage, ${month} (UTC)`);
console.log(`\nMonthly active users: ${mau[0]?.users ?? 0}`);
table(`Daily active users, last ${days} days`, dau, ["day", "users"]);
table("Systems this month", systems, ["os", "arch", "users"]);
table("Versions this month", versions, ["version", "users"]);
table("Desktop app vs command line this month", modes, ["mode", "users"]);

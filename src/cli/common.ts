import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolvePaths } from "../core/paths.ts";

/** What every `mingle` command shares: arguments, the two API clients, standard input and output. */

export class CliError extends Error {
  readonly code: string;
  readonly next: string;
  constructor(code: string, next: string) {
    super(code);
    this.code = code;
    this.next = next;
  }
}

export const OPTIONS = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  file: { type: "string", multiple: true },
  to: { type: "string" },
  "reply-platform-id": { type: "string" },
  "ref-sender": { type: "string" },
  "force-long": { type: "boolean" },
  limit: { type: "string" },
  before: { type: "string" },
  around: { type: "string" },
  since: { type: "string" },
  in: { type: "string" },
  out: { type: "string" },
  from: { type: "string" },
  all: { type: "boolean" },
  clear: { type: "boolean" },
  status: { type: "string" },
  at: { type: "string" },
  every: { type: "string" },
  check: { type: "string" },
  once: { type: "boolean" },
  match: { type: "string" },
  "no-match": { type: "boolean" },
  isolated: { type: "boolean" },
  "no-isolated": { type: "boolean" },
  urgent: { type: "boolean" },
  "no-urgent": { type: "boolean" },
  mute: { type: "boolean" },
  default: { type: "boolean" },
  for: { type: "string" },
  by: { type: "string" },
  chat: { type: "string" },
  full: { type: "boolean" },
  "text-stdin": { type: "boolean" },
  name: { type: "string" },
  harness: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  role: { type: "string" },
  "role-file": { type: "string" },
  "remove-home": { type: "boolean" },
  "no-open": { type: "boolean" },
  "stop-on-stdin-close": { type: "boolean" },
  "login-shell-env": { type: "boolean" },
  port: { type: "string" },
  agent: { type: "string" },
  lines: { type: "string" },
  prompt: { type: "boolean" },
  bypass: { type: "string" },
  wait: { type: "string" },
  mode: { type: "string" },
  set: { type: "string", multiple: true },
  manual: { type: "boolean" },
  plan: { type: "boolean" },
  home: { type: "string" },
} as const;

export function parse(argv: string[]) {
  return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
}

export type Flags = ReturnType<typeof parse>["values"];

// ------------------------------------------------------------------- client

/** A request body: JSON, or raw bytes with their content type (an avatar). */
export type Body = { raw: Uint8Array; type: string } | unknown;

const isRaw = (body: Body): body is { raw: Uint8Array; type: string } =>
  typeof body === "object" && body !== null && "raw" in body && (body as { raw: unknown }).raw instanceof Uint8Array;

export type Call = <T>(method: string, path: string, body?: Body) => Promise<T>;

async function request<T>(base: string, token: string, method: string, path: string, body?: Body): Promise<T> {
  let response: Response;
  const raw = body !== undefined && isRaw(body) ? body : undefined;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(raw ? { "content-type": raw.type } : body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(raw ? { body: Buffer.from(raw.raw) } : body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new CliError("mingle_not_running", 'Mingle is not running. Start it with "mingle start"');
  }
  const type = response.headers.get("content-type") ?? "";
  const payload = type.includes("json") ? await response.json() : await response.text();
  if (!response.ok) {
    const error = payload as { error?: string; next?: string };
    throw new CliError(error.error ?? `http_${response.status}`, error.next ?? "unexpected response from Mingle");
  }
  return payload as T;
}

export function agentClient(): Call {
  const base = process.env.MINGLE_API;
  const token = process.env.MINGLE_TOKEN;
  if (!base || !token) {
    throw new CliError(
      "not_in_agent_session",
      "this command is for agents; it needs MINGLE_API and MINGLE_TOKEN, which Mingle sets in the agent's session",
    );
  }
  return (method, path, body) => request(base, token, method, path, body);
}

export function adminClient(): Call {
  const paths = resolvePaths();
  if (!existsSync(paths.runtime)) {
    throw new CliError("mingle_not_running", 'Mingle is not running. Start it with "mingle start"');
  }
  const runtime = JSON.parse(readFileSync(paths.runtime, "utf8")) as { url: string; adminToken: string };
  return (method, path, body) => request(runtime.url, runtime.adminToken, method, path, body);
}

/**
 * The owner's routes that are not one agent's (brains, the usage ping, reconnecting): inside an
 * agent's session they go over its own token through `/v1/agent/owner/*`, which works on an SSH
 * host with no runtime.json and allows only what an agent may do (docs/spec.md 5.3).
 */
export function ownerClient(): Call {
  if (!process.env.MINGLE_TOKEN) return adminClient();
  const call = agentClient();
  return (method, path, body) => call(method, path.replace(/^\/v1\/admin\//, "/v1/agent/owner/"), body);
}

// -------------------------------------------------------------------- input

export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function need(value: string | undefined, code: string, next: string): string {
  if (!value) throw new CliError(code, next);
  return value;
}

// ------------------------------------------------------------------ output

let jsonMode = false;

export function setJsonMode(on: boolean): void {
  jsonMode = on;
}

export function print(data: unknown, text: () => string): void {
  console.log(jsonMode ? JSON.stringify(data, null, 2) : text());
}

export function time(ms: number | null): string {
  if (ms === null) return "-";
  const d = new Date(ms);
  return d.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  DeliverOutcome,
  Harness,
  HarnessEvents,
  HarnessInfo,
  HarnessSession,
  HarnessStatus,
  InstallPlanInfo,
  ModelInfo,
  ModelList,
  OpenOptions,
  SignInState,
} from "./harness.ts";
import { HarnessError } from "./harness.ts";

const execFileAsync = promisify(execFile);

/** Standard directories checked when Mingle starts from Finder without the user's shell PATH. */
const EXTRA_BIN_DIRS = [join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

/** Simple monochrome Orca fin mark for light and dark surfaces. */
const ORCA_SVG = (fill: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><path fill="${fill}" d="M4.2 17.6C4.8 11.4 9.5 6 16.4 4.2c.5-.1.9.3.8.8-.7 2.8-.2 5.4 1.6 7.5 1 1.1 1.4 2.5 1 3.9-.5 1.8-2.3 3-4.6 3.2-2.2.2-4.6-.5-6.8-1.5-1.5-.7-2.9-1-4.2-.5Zm9.9-6.9a1.35 1.35 0 1 0 0 2.7 1.35 1.35 0 0 0 0-2.7Z"/></svg>`,
  )}`;

export const ORCA_ICON = {
  light: ORCA_SVG("#111111"),
  dark: ORCA_SVG("#F5F5F5"),
} as const;

/** Discriminated target address for an Orca bot: local, on a paired server, or on a paired computer. */
export type OrcaBotTarget =
  | { readonly kind: "local"; readonly botId: string }
  | { readonly kind: "server"; readonly serverOn: string; readonly botId: string }
  | { readonly kind: "client"; readonly clientId: string; readonly botId: string };

const LOCAL_PREFIX = "bot:";
const SERVER_PREFIX = "on:";
const CLIENT_PREFIX = "client:";
const UNREACHABLE_PREFIX = "unreachable:";

export function formatOrcaBotTarget(target: OrcaBotTarget): string {
  switch (target.kind) {
    case "local":
      return `${LOCAL_PREFIX}${target.botId}`;
    case "server":
      return `${SERVER_PREFIX}${encodeURIComponent(target.serverOn)}/${LOCAL_PREFIX}${target.botId}`;
    case "client":
      return `${CLIENT_PREFIX}${encodeURIComponent(target.clientId)}/${LOCAL_PREFIX}${target.botId}`;
  }
}

export function parseOrcaBotTarget(model: string | null | undefined): OrcaBotTarget | "unreachable" | null {
  const raw = model?.trim();
  if (!raw) return null;
  if (raw.startsWith(UNREACHABLE_PREFIX)) return "unreachable";
  if (raw.startsWith(LOCAL_PREFIX)) {
    const botId = raw.slice(LOCAL_PREFIX.length).trim();
    return botId ? { kind: "local", botId } : null;
  }
  if (raw.startsWith(SERVER_PREFIX)) {
    const rest = raw.slice(SERVER_PREFIX.length);
    const sep = rest.indexOf(`/${LOCAL_PREFIX}`);
    if (sep <= 0) return null;
    try {
      const serverOn = decodeURIComponent(rest.slice(0, sep)).trim();
      const botId = rest.slice(sep + 1 + LOCAL_PREFIX.length).trim();
      return serverOn && botId ? { kind: "server", serverOn, botId } : null;
    } catch {
      return null;
    }
  }
  if (raw.startsWith(CLIENT_PREFIX)) {
    const rest = raw.slice(CLIENT_PREFIX.length);
    const sep = rest.indexOf(`/${LOCAL_PREFIX}`);
    if (sep <= 0) return null;
    try {
      const clientId = decodeURIComponent(rest.slice(0, sep)).trim();
      const botId = rest.slice(sep + 1 + LOCAL_PREFIX.length).trim();
      return clientId && botId ? { kind: "client", clientId, botId } : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function orcaSendTargetArgs(target: OrcaBotTarget): string[] {
  switch (target.kind) {
    case "local":
      return ["--to", `${LOCAL_PREFIX}${target.botId}`];
    case "server":
      return ["--on", target.serverOn, "--to", `${LOCAL_PREFIX}${target.botId}`];
    case "client":
      return ["--on-client", target.clientId, "--to", `${LOCAL_PREFIX}${target.botId}`];
  }
}

export interface OrcaBotRosterEntry {
  readonly id: string;
  readonly name: string;
  readonly agent?: string;
  readonly paused?: boolean;
  readonly server?: { readonly name: string; readonly on: string };
}

export interface OrcaBotRosterClient {
  readonly name: string;
  readonly onClient: string;
  readonly bots: readonly { readonly id: string; readonly name: string }[];
  readonly moreBots?: true;
}

export interface OrcaBotListPayload {
  readonly bots?: readonly OrcaBotRosterEntry[];
  readonly clients?: readonly OrcaBotRosterClient[];
  readonly unreachable?: readonly { readonly name: string }[];
}

export interface OrcaInboxMessage {
  readonly id?: string;
  readonly sequence?: number;
  readonly thread_id?: string | null;
  readonly reply_to?: string | null;
  readonly in_reply_to?: string | null;
  readonly type?: string;
  readonly from_handle?: string | null;
  readonly body?: string;
  readonly payload?: unknown;
}

export interface OrcaExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface OrcaCliRunner {
  findExecutable(): string | null;
  exec(
    bin: string,
    args: readonly string[],
    options?: { readonly stdin?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<OrcaExecResult>;
  waitCheck(
    bin: string,
    terminalHandle: string,
    timeoutMs: number,
    options: { readonly signal: AbortSignal; readonly onKeepalive: () => void },
  ): Promise<readonly OrcaInboxMessage[]>;
}

export interface MingleBridgeApi {
  hasReplied(apiUrl: string, token: string, chatId: string, messageId: string): Promise<boolean>;
  reply(apiUrl: string, token: string, messageId: string, text: string): Promise<void>;
  send(apiUrl: string, token: string, chatId: string, text: string): Promise<void>;
}

export interface OrcaHarnessDeps {
  readonly cli?: OrcaCliRunner;
  readonly bridgeApi?: MingleBridgeApi;
  readonly checkTimeoutMs?: number;
  readonly checkErrorBackoffMs?: number;
}

function defaultEnv(): NodeJS.ProcessEnv {
  const pathSep = process.platform === "win32" ? ";" : ":";
  const current = process.env.PATH ?? "";
  const extra = process.platform === "win32" ? [] : EXTRA_BIN_DIRS.filter((d) => !current.split(pathSep).includes(d));
  return {
    ...process.env,
    ...(extra.length > 0 ? { PATH: [...extra, current].filter(Boolean).join(pathSep) } : {}),
  };
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findOrcaExecutable(): string | null {
  const override = process.env.ORCA_CLI_COMMAND?.trim();
  if (override) return override;
  const names = process.platform === "win32" ? ["orca.exe"] : process.platform === "linux" ? ["orca-ide"] : ["orca"];
  const pathSep = process.platform === "win32" ? ";" : ":";
  const dirs = [
    ...(process.env.PATH ?? "").split(pathSep).filter(Boolean),
    ...(process.platform === "win32" ? [] : EXTRA_BIN_DIRS),
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function parseJsonEnvelope(stdout: string): {
  readonly ok: boolean;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: string; readonly message?: string };
} {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("orca returned empty output");
  // Some commands may print keepalive lines before the final JSON payload.
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as string;
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if ("_keepalive" in parsed || "_heartbeat" in parsed) continue;
      if (typeof parsed.ok === "boolean") {
        return parsed as {
          ok: boolean;
          result?: Record<string, unknown>;
          error?: { code?: string; message?: string };
        };
      }
    } catch {
      // Try full JSON parse below for pretty-printed multi-line JSON.
    }
  }
  const full = JSON.parse(trimmed) as {
    ok?: boolean;
    result?: Record<string, unknown>;
    error?: { code?: string; message?: string };
  };
  return {
    ok: full.ok !== false,
    ...(full.result ? { result: full.result } : {}),
    ...(full.error ? { error: full.error } : {}),
  };
}

class OrcaCliError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "OrcaCliError";
    this.code = code;
  }
}

function defaultCliRunner(): OrcaCliRunner {
  return {
    findExecutable: findOrcaExecutable,
    async exec(bin, args, options) {
      if (options?.stdin !== undefined) {
        return await new Promise<OrcaExecResult>((resolve, reject) => {
          const child = spawn(bin, [...args], {
            env: defaultEnv(),
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          let settled = false;
          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            fn();
          };
          const onAbort = () => {
            child.kill("SIGTERM");
            finish(() => reject(new OrcaCliError("aborted", "orca command aborted")));
          };
          options.signal?.addEventListener("abort", onAbort, { once: true });
          const timer = options.timeoutMs
            ? setTimeout(() => {
                child.kill("SIGTERM");
                finish(() => reject(new OrcaCliError("timeout", "orca command timed out")));
              }, options.timeoutMs)
            : undefined;
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", (chunk: string) => {
            stdout += chunk;
          });
          child.stderr.on("data", (chunk: string) => {
            stderr += chunk;
          });
          child.on("error", (err) => finish(() => reject(err)));
          child.on("close", (code) => {
            finish(() => {
              if (code === 0 || stdout.trim().startsWith("{")) resolve({ stdout, stderr });
              else reject(new OrcaCliError("cli_failed", stderr.trim() || `orca exited with code ${code ?? "null"}`));
            });
          });
          child.stdin.end(options.stdin, "utf8");
        });
      }
      try {
        const { stdout, stderr } = await execFileAsync(bin, [...args], {
          env: defaultEnv(),
          timeout: options?.timeoutMs ?? 20_000,
          maxBuffer: 10 * 1024 * 1024,
          signal: options?.signal,
        });
        return { stdout, stderr };
      } catch (error) {
        const err = error as { stdout?: string; stderr?: string; message?: string; code?: string };
        if (typeof err.stdout === "string" && err.stdout.trim().startsWith("{")) {
          return { stdout: err.stdout, stderr: err.stderr ?? "" };
        }
        throw new OrcaCliError(err.code ?? "cli_failed", err.stderr?.trim() || err.message || "orca command failed");
      }
    },

    async waitCheck(bin, terminalHandle, timeoutMs, options) {
      return await new Promise<readonly OrcaInboxMessage[]>((resolve, reject) => {
        const args = [
          "orchestration",
          "check",
          "--terminal",
          terminalHandle,
          "--wait",
          "--timeout-ms",
          String(timeoutMs),
          "--full",
          "--environment",
          "local",
          "--json",
        ];
        const child = spawn(bin, args, {
          env: defaultEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let stderrBuf = "";
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          options.signal.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () => {
          child.kill("SIGTERM");
          finish(() => reject(new OrcaCliError("aborted", "wait check aborted")));
        };
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
          stderrBuf += chunk;
          let idx = stderrBuf.indexOf("\n");
          while (idx >= 0) {
            const line = stderrBuf.slice(0, idx).trim();
            stderrBuf = stderrBuf.slice(idx + 1);
            if (line.includes("_keepalive") || line.includes("_heartbeat")) {
              options.onKeepalive();
            }
            idx = stderrBuf.indexOf("\n");
          }
        });
        child.on("error", (err) => finish(() => reject(err)));
        child.on("close", (code) => {
          finish(() => {
            if (!stdout.trim()) {
              if (code === 0) resolve([]);
              else reject(new OrcaCliError("cli_failed", stderr.trim() || `orca check exited (${code ?? "null"})`));
              return;
            }
            try {
              const env = parseJsonEnvelope(stdout);
              if (!env.ok) {
                reject(new OrcaCliError(env.error?.code ?? "check_failed", env.error?.message ?? "orca check failed"));
                return;
              }
              const messages = Array.isArray(env.result?.messages) ? (env.result?.messages as OrcaInboxMessage[]) : [];
              resolve(messages);
            } catch (err) {
              reject(err);
            }
          });
        });
      });
    },
  };
}

function defaultBridgeApi(): MingleBridgeApi {
  return {
    async hasReplied(apiUrl, token, chatId, messageId) {
      const response = await fetch(`${apiUrl}/v1/agent/chats/${encodeURIComponent(chatId)}/messages?limit=15`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) return false;
      const rows = (await response.json()) as { id?: string; text?: string }[];
      const needle = `reply_to=${messageId}`;
      return rows.some((row) => typeof row.text === "string" && row.text.includes(needle) && row.text.includes(" you"));
    },
    async reply(apiUrl, token, messageId, text) {
      const response = await fetch(`${apiUrl}/v1/agent/messages/reply`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ messageId, text }),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`mingle reply failed (${response.status}): ${detail}`);
      }
    },
    async send(apiUrl, token, chatId, text) {
      const response = await fetch(`${apiUrl}/v1/agent/messages/send`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ chatId, text }),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`mingle send failed (${response.status}): ${detail}`);
      }
    },
  };
}

export function buildOrcaModels(payload: OrcaBotListPayload): ModelInfo[] {
  const models: ModelInfo[] = [];
  const bots = payload.bots ?? [];
  let assignedDefault = false;

  // Local bots first, then paired server bots, then paired computer bots, then offline servers.
  const localBots = bots.filter((b) => !b.server);
  const serverBots = bots.filter((b) => Boolean(b.server));

  for (const bot of localBots) {
    const isDefault = !assignedDefault && !bot.paused;
    if (isDefault) assignedDefault = true;
    models.push({
      id: formatOrcaBotTarget({ kind: "local", botId: bot.id }),
      name: bot.agent ? `${bot.name} (${bot.agent})` : bot.name,
      ...(isDefault ? { isDefault: true } : {}),
      ...(bot.paused ? { disabled: "Paused in Orca" } : {}),
    });
  }

  for (const bot of serverBots) {
    const server = bot.server;
    if (!server) continue;
    const isDefault = !assignedDefault && !bot.paused;
    if (isDefault) assignedDefault = true;
    models.push({
      id: formatOrcaBotTarget({ kind: "server", serverOn: server.on, botId: bot.id }),
      name: bot.agent ? `${bot.name} (${bot.agent})` : bot.name,
      provider: server.name,
      ...(isDefault ? { isDefault: true } : {}),
      ...(bot.paused ? { disabled: "Paused in Orca" } : {}),
    });
  }

  for (const client of payload.clients ?? []) {
    for (const bot of client.bots) {
      const isDefault = !assignedDefault;
      if (isDefault) assignedDefault = true;
      models.push({
        id: formatOrcaBotTarget({ kind: "client", clientId: client.onClient, botId: bot.id }),
        name: bot.name,
        provider: client.name,
        ...(isDefault ? { isDefault: true } : {}),
      });
    }
  }

  for (const server of payload.unreachable ?? []) {
    models.push({
      id: `${UNREACHABLE_PREFIX}${encodeURIComponent(server.name)}`,
      name: server.name,
      provider: "offline",
      disabled: "Paired Orca server is not reachable now",
    });
  }

  return models;
}

export interface InboundMessageRef {
  readonly messageId: string;
  readonly chatId: string;
}

/** Extract `[msg=<id> chat=<chatId> ...]` headers that Mingle's formatter placed in the turn input. */
export function extractInboundRefs(input: string): InboundMessageRef[] {
  const refs: InboundMessageRef[] = [];
  const seen = new Set<string>();
  const pattern = /\[msg=([^\s\]]+)\s+chat=([^\s\]]+)/g;
  for (const match of input.matchAll(pattern)) {
    const messageId = match[1];
    const chatId = match[2];
    if (!messageId || !chatId || seen.has(messageId)) continue;
    seen.add(messageId);
    refs.push({ messageId, chatId });
  }
  return refs;
}

/** Sentinel replies mean "turn done, nothing extra to post through the bridge". */
const SENTINEL_REPLY =
  /^(?:done|ok|okay|no_reply|no reply|skip|ack|acknowledged|已完成|完成|已回复|无需回复|跳过)[.!。！]?$/i;

export function isSentinelReply(text: string): boolean {
  const trimmed = text.trim();
  return !trimmed || SENTINEL_REPLY.test(trimmed);
}

/** Parse optional `[reply:<msgId>]` sections from a remote bot answer; otherwise treat as one reply. */
export function parseBridgeReplies(
  rawText: string,
  refs: readonly InboundMessageRef[],
): { readonly messageId: string; readonly text: string }[] {
  const trimmed = rawText.trim();
  if (isSentinelReply(trimmed)) return [];
  const tagPattern = /\[reply:([^\s\]]+)\]\s*/g;
  const matches = [...trimmed.matchAll(tagPattern)];
  if (matches.length > 0) {
    const out: { messageId: string; text: string }[] = [];
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i] as RegExpExecArray;
      const msgId = m[1];
      const start = (m.index ?? 0) + m[0].length;
      const end =
        i + 1 < matches.length ? ((matches[i + 1] as RegExpExecArray).index ?? trimmed.length) : trimmed.length;
      const body = trimmed.slice(start, end).trim();
      if (msgId && body && !isSentinelReply(body)) out.push({ messageId: msgId, text: body });
    }
    return out;
  }
  const target = refs.at(-1);
  return target ? [{ messageId: target.messageId, text: trimmed }] : [];
}

function inlineEnvNote(env: Readonly<Record<string, string>>): string {
  const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  const prefix = Object.entries(env)
    .filter(([k]) => k.startsWith("MINGLE_"))
    .map(([k, v]) => `${k}=${quote(v)}`)
    .join(" ");
  return [
    "## Calling the Mingle CLI from your shell",
    "",
    'Your shell does not inherit MINGLE_ variables. Wherever the guide writes `"$MINGLE_CLI"`, prefix the command with:',
    "",
    "```",
    `${prefix} ${quote(env.MINGLE_CLI ?? "mingle")}`,
    "```",
  ].join("\n");
}

/**
 * Strip local CLI instructions from the prompt sent to a remote paired computer.
 * Remote computers cannot reach 127.0.0.1 and must never receive the local MINGLE_TOKEN.
 */
function stripLocalManual(appendSystemPrompt: string): string {
  const roleStart = appendSystemPrompt.indexOf("## Role");
  if (roleStart >= 0) {
    const manualMarker = appendSystemPrompt.indexOf("\n# Mingle CLI", roleStart);
    return (
      manualMarker > roleStart ? appendSystemPrompt.slice(roleStart, manualMarker) : appendSystemPrompt.slice(roleStart)
    ).trim();
  }
  return appendSystemPrompt.slice(0, 4000).trim();
}

export function buildOrcaPrimer(
  target: OrcaBotTarget,
  appendSystemPrompt: string,
  env: Readonly<Record<string, string>>,
): string {
  if (target.kind === "local") {
    return [
      appendSystemPrompt.trim(),
      inlineEnvNote(env),
      [
        "## Orca bridge completion rule",
        "Use the `mingle` CLI above (`message reply`, `message send`, `chat`, `contact`, `task`) so all DingTalk/IM replies pass Mingle's safety guardrails.",
        'Once you have finished this turn, reply to the Orca mail with `orca orchestration reply --id <msg_id> --body "DONE"` so Mingle knows this turn is complete.',
      ].join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  // Remote paired computer or server: NEVER include MINGLE_TOKEN or 127.0.0.1 URLs.
  const safeRole = stripLocalManual(appendSystemPrompt);
  return [
    safeRole,
    [
      "## Remote Mingle Bridge",
      "You are serving a Mingle IM channel from a paired Orca computer. You do NOT have access to the sender's local `mingle` CLI.",
      'Put your final user-facing reply directly in `orca orchestration reply --id <msg_id> --body "<your reply>"`; Mingle on the local machine will deliver it through its safety guardrails (blacklist, draft approval, quote-reply, and @mentions).',
      "If multiple messages arrive in one batch, prefix each answer with `[reply:<msg_id>]`.",
      "If no message should be sent back to the chat, reply with `NO_REPLY`.",
    ].join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function parseOrcaPayload(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractChatIdFromHandle(handle: string | null | undefined): string | null {
  if (!handle) return null;
  const match = /^orca_session_id:([a-zA-Z0-9_-]+)$/.exec(handle.trim());
  return match?.[1] ?? null;
}

function extractRequestIdFromMessage(msg: OrcaInboxMessage): string | null {
  const payload = parseOrcaPayload(msg.payload);
  if (typeof payload?.requestId === "string" && payload.requestId) return payload.requestId;
  if (typeof msg.thread_id === "string" && msg.thread_id) return msg.thread_id;
  if (typeof msg.in_reply_to === "string" && msg.in_reply_to) return msg.in_reply_to;
  if (typeof msg.reply_to === "string" && msg.reply_to) return msg.reply_to;
  return null;
}

function isIntermediateAcceptance(msg: OrcaInboxMessage): boolean {
  const payload = parseOrcaPayload(msg.payload);
  if (!payload) return false;
  return payload.acceptance === true || payload.kind === "acceptance";
}

function isStaleChatError(code: string, message: string): boolean {
  const lower = `${code} ${message}`.toLowerCase();
  return (
    lower.includes("orca bot chats") ||
    lower.includes("chat_closed") ||
    lower.includes("chat_not_found") ||
    lower.includes("closed chat") ||
    lower.includes("takes no mail")
  );
}

function isStaleTerminalError(code: string, message: string): boolean {
  const lower = `${code} ${message}`.toLowerCase();
  return (
    lower.includes("no_active_sender_terminal") ||
    lower.includes("terminal_handle_stale") ||
    lower.includes("terminal_not_found")
  );
}

interface WaitingTurn {
  readonly requestId: string;
  readonly onReply: (msg: OrcaInboxMessage) => void;
  readonly onProgress: () => void;
  readonly onError: (error: Error) => void;
}

/**
 * Shared Orca terminal mailbox with a single `orchestration check --wait` dispatcher loop.
 * Keeps at most one dedicated bridge terminal open in Orca regardless of how many Mingle agents use Orca.
 */
class OrcaMailbox {
  private readonly cli: OrcaCliRunner;
  private readonly checkTimeoutMs: number;
  private readonly checkErrorBackoffMs: number;
  private handle: string | null = null;
  private creating: Promise<string> | null = null;
  private readonly waiters = new Map<string, WaitingTurn>();
  private loopAbort: AbortController | null = null;
  private loopRunning = false;
  private activeSessions = 0;

  constructor(cli: OrcaCliRunner, checkTimeoutMs: number, checkErrorBackoffMs: number) {
    this.cli = cli;
    this.checkTimeoutMs = checkTimeoutMs;
    this.checkErrorBackoffMs = checkErrorBackoffMs;
  }

  retain(): void {
    this.activeSessions++;
  }

  async release(bin: string): Promise<void> {
    this.activeSessions = Math.max(0, this.activeSessions - 1);
    if (this.activeSessions === 0 && this.waiters.size === 0) {
      this.stopLoop();
      const handle = this.handle;
      this.handle = null;
      if (handle) {
        await this.cli
          .exec(bin, ["terminal", "close", "--terminal", handle, "--environment", "local", "--json"], {
            timeoutMs: 10_000,
          })
          .catch(() => {});
      }
    }
  }

  async ensureHandle(bin: string, forceRecreate = false): Promise<string> {
    if (!forceRecreate && this.handle) return this.handle;
    if (forceRecreate) this.handle = null;
    if (this.creating) return this.creating;
    this.creating = this.createHandle(bin).finally(() => {
      this.creating = null;
    });
    return this.creating;
  }

  private async createHandle(bin: string): Promise<string> {
    const createArgs = ["terminal", "create", "--title", "Mingle Ding Bridge", "--environment", "local", "--json"];
    const first = await this.cli.exec(bin, createArgs, { timeoutMs: 15_000 }).catch(() => null);
    let handle = first ? this.extractHandle(first.stdout) : null;
    if (!handle) {
      // Fallback: explicitly target the first available Orca worktree when cwd has no active worktree.
      const wtRes = await this.cli.exec(bin, ["worktree", "list", "--limit", "1", "--environment", "local", "--json"], {
        timeoutMs: 15_000,
      });
      const wtEnv = parseJsonEnvelope(wtRes.stdout);
      const worktrees = Array.isArray(wtEnv.result?.worktrees) ? (wtEnv.result?.worktrees as { id?: string }[]) : [];
      const wtId = worktrees[0]?.id;
      if (!wtId) {
        throw new HarnessError("provider", "Orca has no open workspace to host the Mingle bridge terminal.");
      }
      const second = await this.cli.exec(
        bin,
        [
          "terminal",
          "create",
          "--worktree",
          `id:${wtId}`,
          "--title",
          "Mingle Ding Bridge",
          "--environment",
          "local",
          "--json",
        ],
        { timeoutMs: 15_000 },
      );
      handle = this.extractHandle(second.stdout);
    }
    if (!handle) {
      throw new HarnessError("provider", "Could not create an Orca bridge terminal handle.");
    }
    this.handle = handle;
    return handle;
  }

  private extractHandle(stdout: string): string | null {
    try {
      const env = parseJsonEnvelope(stdout);
      if (!env.ok) return null;
      const terminal = env.result?.terminal as { handle?: string } | undefined;
      return terminal?.handle ?? (typeof env.result?.handle === "string" ? env.result.handle : null);
    } catch {
      return null;
    }
  }

  watch(bin: string, waiter: WaitingTurn): void {
    this.waiters.set(waiter.requestId, waiter);
    this.ensureLoop(bin);
  }

  unwatch(requestId: string): void {
    this.waiters.delete(requestId);
    if (this.waiters.size === 0) this.stopLoop();
  }

  private stopLoop(): void {
    this.loopAbort?.abort();
    this.loopAbort = null;
  }

  private ensureLoop(bin: string): void {
    if (this.loopRunning) return;
    this.loopRunning = true;
    const abort = new AbortController();
    this.loopAbort = abort;
    void this.runLoop(bin, abort).finally(() => {
      this.loopRunning = false;
      if (this.loopAbort === abort) this.loopAbort = null;
      if (this.waiters.size > 0 && !abort.signal.aborted) {
        this.ensureLoop(bin);
      }
    });
  }

  private async runLoop(bin: string, abort: AbortController): Promise<void> {
    while (!abort.signal.aborted && this.waiters.size > 0) {
      const handle = this.handle;
      if (!handle) {
        this.failAll(new Error("Orca bridge terminal handle is no longer active"));
        return;
      }
      try {
        const messages = await this.cli.waitCheck(bin, handle, this.checkTimeoutMs, {
          signal: abort.signal,
          onKeepalive: () => {
            for (const waiter of this.waiters.values()) waiter.onProgress();
          },
        });
        for (const msg of messages) {
          if (msg.from_handle === handle) continue;
          const requestId = extractRequestIdFromMessage(msg);
          if (!requestId) continue;
          const waiter = this.waiters.get(requestId);
          if (!waiter) continue;
          if (isIntermediateAcceptance(msg)) {
            waiter.onProgress();
            continue;
          }
          this.waiters.delete(requestId);
          waiter.onReply(msg);
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        const err = error as OrcaCliError;
        if (isStaleTerminalError(err.code ?? "", err.message ?? "")) {
          this.handle = null;
          this.failAll(new Error("Orca bridge terminal was closed while waiting for a reply"));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, this.checkErrorBackoffMs));
      }
    }
  }

  private failAll(error: Error): void {
    const pending = [...this.waiters.values()];
    this.waiters.clear();
    for (const waiter of pending) waiter.onError(error);
  }
}

export function orcaHarness(deps: OrcaHarnessDeps = {}): Harness {
  const cli = deps.cli ?? defaultCliRunner();
  const bridgeApi = deps.bridgeApi ?? defaultBridgeApi();
  const checkTimeoutMs = deps.checkTimeoutMs ?? 60_000;
  const checkErrorBackoffMs = deps.checkErrorBackoffMs ?? 1500;
  const mailbox = new OrcaMailbox(cli, checkTimeoutMs, checkErrorBackoffMs);
  /** In-memory sessionId -> Orca chatId cache for fast resume across reopens. */
  const chatIds = new Map<string, string>();

  async function probeStatus(): Promise<{
    readonly bin: string | null;
    readonly running: boolean;
    readonly version?: string;
    readonly reason?: string;
  }> {
    const bin = cli.findExecutable();
    if (!bin) return { bin: null, running: false };
    try {
      const res = await cli.exec(bin, ["status", "--environment", "local", "--json"], { timeoutMs: 8_000 });
      const env = parseJsonEnvelope(res.stdout);
      const runtime = env.result?.runtime as { reachable?: boolean; state?: string; appVersion?: string } | undefined;
      if (env.ok && runtime?.reachable) {
        return {
          bin,
          running: true,
          ...(runtime.appVersion ? { version: runtime.appVersion } : {}),
        };
      }
      return {
        bin,
        running: false,
        ...(runtime?.appVersion ? { version: runtime.appVersion } : {}),
        reason: "Orca desktop is not running. Open Orca to connect its bots.",
      };
    } catch {
      return {
        bin,
        running: false,
        reason: "Orca desktop is not running. Open Orca to connect its bots.",
      };
    }
  }

  async function listRoster(bin: string): Promise<OrcaBotListPayload> {
    const res = await cli.exec(bin, ["bot", "list", "--environment", "local", "--json"], { timeoutMs: 15_000 });
    const env = parseJsonEnvelope(res.stdout);
    if (!env.ok) {
      throw new HarnessError("provider", env.error?.message ?? "Failed to list Orca bots");
    }
    return (env.result ?? {}) as OrcaBotListPayload;
  }

  async function findExistingLocalChat(bin: string, botId: string, sessionTag: string): Promise<string | null> {
    try {
      const res = await cli.exec(bin, ["bot", "chats", "--bot", botId, "--environment", "local", "--json"], {
        timeoutMs: 10_000,
      });
      const env = parseJsonEnvelope(res.stdout);
      if (!env.ok) return null;
      const chats = Array.isArray(env.result?.chats)
        ? (env.result?.chats as { id?: string; title?: string; closed?: boolean }[])
        : [];
      const hit = chats.find((c) => !c.closed && typeof c.title === "string" && c.title.includes(sessionTag));
      return hit?.id ?? null;
    } catch {
      return null;
    }
  }

  async function resolveTarget(bin: string, model: string | null | undefined): Promise<OrcaBotTarget> {
    const parsed = parseOrcaBotTarget(model);
    if (parsed === "unreachable") {
      throw new HarnessError("provider", "The selected paired Orca server is offline.");
    }
    if (parsed) return parsed;
    const roster = await listRoster(bin);
    const models = buildOrcaModels(roster);
    const first = models.find((m) => !m.disabled);
    const fallback = first ? parseOrcaBotTarget(first.id) : null;
    if (!fallback || fallback === "unreachable") {
      throw new HarnessError("model_unavailable", "No active Orca bot is available. Create or unpause a bot in Orca.");
    }
    return fallback;
  }

  const baseInfo = (status: Awaited<ReturnType<typeof probeStatus>>): HarnessStatus => ({
    id: "orca",
    name: "Orca",
    ...(status.version ? { version: status.version } : {}),
    icon: ORCA_ICON,
    noEnv: true,
    installed: Boolean(status.bin),
    ...(status.bin && !status.running && status.reason
      ? { disabled: { code: "orca_not_running", reason: status.reason } }
      : {}),
    canInstall: false,
    canSignIn: false,
    canUpdate: false,
  });

  return {
    async available(): Promise<HarnessInfo[]> {
      const status = await probeStatus();
      return status.bin ? [baseInfo(status)] : [];
    },

    async catalog(): Promise<HarnessStatus[]> {
      return [baseInfo(await probeStatus())];
    },

    name() {
      return "Orca";
    },

    acceptsEnv() {
      return false;
    },

    async signInState(): Promise<SignInState> {
      const status = await probeStatus();
      if (!status.bin) return { kind: "unknown" };
      if (!status.running) return { kind: "signed_out", ...(status.reason ? { detail: status.reason } : {}) };
      return { kind: "signed_in", account: "orca:local" };
    },

    async installPlan(): Promise<InstallPlanInfo> {
      return {
        kind: "unsupported",
        detail: "Install the Orca desktop app and enable its CLI, then reopen this page.",
        source: "https://orca.dev",
      };
    },

    async models(): Promise<ModelList> {
      const status = await probeStatus();
      if (!status.bin) {
        throw new HarnessError("not_installed", "orca is not installed on this computer");
      }
      if (!status.running) {
        return { kind: "unauthenticated" };
      }
      const roster = await listRoster(status.bin);
      return { kind: "ok", models: buildOrcaModels(roster) };
    },

    async open(options: OpenOptions, events: HarnessEvents): Promise<HarnessSession> {
      const status = await probeStatus();
      if (!status.bin) {
        throw new HarnessError("not_installed", "orca is not installed on this computer");
      }
      if (!status.running) {
        throw new HarnessError("provider", status.reason ?? "Orca desktop is not running.");
      }
      const bin = status.bin;
      const target = await resolveTarget(bin, options.model);

      // Reuse existing session id on resume; otherwise mint a fresh opaque session tag.
      let sessionId = options.resume?.startsWith("orca-") ? options.resume : `orca-${randomUUID().slice(0, 8)}`;
      let chatId = chatIds.get(sessionId) ?? null;
      let resumed = Boolean(options.resume && options.resume === sessionId && chatId);

      // After a Mingle restart, rediscover the dedicated local Orca chat by its tag in the title.
      if (options.resume && options.resume === sessionId && !chatId && target.kind === "local") {
        const found = await findExistingLocalChat(bin, target.botId, `[${sessionId}]`);
        if (found) {
          chatId = found;
          chatIds.set(sessionId, found);
          resumed = true;
        }
      }
      if (options.resume && !resumed) {
        sessionId = `orca-${randomUUID().slice(0, 8)}`;
      }

      mailbox.retain();
      let primer = resumed ? "" : `${buildOrcaPrimer(target, options.appendSystemPrompt, options.env)}\n\n---\n\n`;
      let activeRequestId: string | null = null;
      let disposed = false;

      const sendToOrca = async (
        body: string,
        delivery: "default" | "queue",
      ): Promise<{ readonly messageId: string }> => {
        const sendOnce = async (handle: string, useChat: string | null): Promise<{ readonly messageId: string }> => {
          const args = [
            "orchestration",
            "send",
            ...orcaSendTargetArgs(target),
            "--from",
            handle,
            ...(useChat ? ["--chat", useChat] : []),
            "--type",
            "question",
            ...(delivery === "queue" ? ["--delivery", "queue"] : []),
            "--subject",
            `Mingle [${sessionId}]`,
            "--body-file",
            "-",
            "--environment",
            "local",
            "--json",
          ];
          const res = await cli.exec(bin, args, { stdin: body, timeoutMs: 25_000 });
          const env = parseJsonEnvelope(res.stdout);
          if (!env.ok) {
            throw new OrcaCliError(env.error?.code ?? "send_failed", env.error?.message ?? "orca send failed");
          }
          const nestedMsg = env.result?.message as { id?: string } | undefined;
          const messageId =
            (typeof env.result?.messageId === "string" && env.result.messageId) ||
            (typeof nestedMsg?.id === "string" ? nestedMsg.id : "");
          if (!messageId) {
            throw new OrcaCliError("send_failed", "orca orchestration send returned no messageId");
          }
          return { messageId };
        };

        let handle = await mailbox.ensureHandle(bin);
        // Local bots always use a dedicated chat (`--chat new` or saved `chatId`).
        // Paired server/client bots try dedicated chat first and fall back to omit `--chat` if refused.
        const desiredChat = chatId ?? "new";
        try {
          return await sendOnce(handle, desiredChat);
        } catch (error) {
          const err = error as OrcaCliError;
          if (isStaleTerminalError(err.code ?? "", err.message ?? "")) {
            handle = await mailbox.ensureHandle(bin, true);
            return await sendOnce(handle, desiredChat);
          }
          if (chatId && isStaleChatError(err.code ?? "", err.message ?? "")) {
            chatId = null;
            chatIds.delete(sessionId);
            return await sendOnce(handle, "new");
          }
          if (target.kind !== "local" && desiredChat === "new") {
            return await sendOnce(handle, null);
          }
          throw error;
        }
      };

      const bridgeReplyIfNeeded = async (
        replyBody: string,
        refs: readonly InboundMessageRef[],
        fallbackChatId: string | null,
      ): Promise<void> => {
        const apiUrl = options.env.MINGLE_API;
        const token = options.env.MINGLE_TOKEN;
        if (!apiUrl || !token) return;
        const replies = parseBridgeReplies(replyBody, refs);
        if (replies.length === 0) {
          if (target.kind !== "local" && fallbackChatId && !isSentinelReply(replyBody)) {
            await bridgeApi.send(apiUrl, token, fallbackChatId, replyBody.trim());
          }
          return;
        }

        if (target.kind === "local") {
          // Local bot: conservative fallback only when unambiguous (1 inbound ref) and not already replied via mingle CLI.
          if (refs.length !== 1 || replies.length !== 1) return;
          const ref = refs[0] as InboundMessageRef;
          const reply = replies[0] as { messageId: string; text: string };
          const alreadyReplied = await bridgeApi
            .hasReplied(apiUrl, token, ref.chatId, ref.messageId)
            .catch(() => false);
          if (alreadyReplied) return;
          await bridgeApi.reply(apiUrl, token, reply.messageId, reply.text);
          return;
        }

        // Remote paired bot: cannot reach local 127.0.0.1 API, so always deliver through Mingle's local safety outbox.
        for (const reply of replies) {
          await bridgeApi.reply(apiUrl, token, reply.messageId, reply.text);
        }
      };

      interface QueuedTurn {
        readonly messageId: string;
        readonly refs: readonly InboundMessageRef[];
        readonly fallbackChatId: string | null;
        settledMsg?: OrcaInboxMessage;
        settledError?: Error;
      }
      const queuedTurns: QueuedTurn[] = [];

      const finishTurn = (turn: QueuedTurn, msg?: OrcaInboxMessage, err?: Error) => {
        if (disposed || activeRequestId !== turn.messageId) return;
        activeRequestId = null;
        const advance = () => {
          if (disposed) return;
          const next = queuedTurns.shift();
          if (!next) return;
          activeRequestId = next.messageId;
          events.onTurnStarted();
          events.onActivity("thinking");
          if (next.settledMsg || next.settledError) {
            finishTurn(next, next.settledMsg, next.settledError);
          }
        };
        if (err) {
          events.onTurnEnded({ kind: "failed", failure: "provider", reason: err.message });
          advance();
          return;
        }
        const resolvedChat = extractChatIdFromHandle(msg?.from_handle);
        if (resolvedChat) {
          chatId = resolvedChat;
          chatIds.set(sessionId, resolvedChat);
        }
        const body = typeof msg?.body === "string" ? msg.body : "";
        void bridgeReplyIfNeeded(body, turn.refs, turn.fallbackChatId)
          .catch(() => {
            // Guardrail rejections (e.g. blacklist 403) are intentional; let Mingle's normal turn-end flow settle.
          })
          .finally(() => {
            if (!disposed) {
              events.onTurnEnded({ kind: "completed" });
              advance();
            }
          });
      };

      const watchTurn = (turn: QueuedTurn) => {
        mailbox.watch(bin, {
          requestId: turn.messageId,
          onProgress: () => {
            if (!disposed && activeRequestId === turn.messageId) events.onProgress?.();
          },
          onReply: (msg) => {
            if (disposed) return;
            if (activeRequestId === turn.messageId) {
              finishTurn(turn, msg);
            } else {
              turn.settledMsg = msg;
            }
          },
          onError: (err) => {
            if (disposed) return;
            if (activeRequestId === turn.messageId) {
              finishTurn(turn, undefined, err);
            } else {
              turn.settledError = err;
            }
          },
        });
      };

      return {
        id: sessionId,
        resumed,

        async deliver(text: string): Promise<{ outcome: DeliverOutcome; reason?: string }> {
          if (disposed) return { outcome: "rejected", reason: "session disposed" };
          const isBusy = activeRequestId !== null;
          const payloadText = primer + text;
          const inboundRefs = extractInboundRefs(text);
          const chatMatch = /\bchat=([^\s\]]+)/.exec(text);
          const fallbackChatId = chatMatch?.[1] ?? null;

          let messageId: string;
          try {
            const receipt = await sendToOrca(payloadText, isBusy ? "queue" : "default");
            messageId = receipt.messageId;
          } catch (error) {
            const err = error as OrcaCliError;
            const code = (err.code ?? "").toLowerCase();
            if (code.includes("bot_not_found") || code.includes("paused")) {
              throw new HarnessError("model_unavailable", err.message);
            }
            return { outcome: "rejected", reason: err.message };
          }

          primer = "";
          const turn: QueuedTurn = { messageId, refs: inboundRefs, fallbackChatId };
          watchTurn(turn);

          if (isBusy) {
            queuedTurns.push(turn);
            return { outcome: "queued" };
          }

          activeRequestId = messageId;
          events.onTurnStarted();
          events.onActivity("thinking");
          return { outcome: "prompted" };
        },

        async abort(): Promise<boolean> {
          const hadWork = activeRequestId !== null || queuedTurns.length > 0;
          if (!hadWork) return false;
          if (activeRequestId) {
            mailbox.unwatch(activeRequestId);
            activeRequestId = null;
          }
          while (queuedTurns.length > 0) {
            const q = queuedTurns.shift();
            if (q) mailbox.unwatch(q.messageId);
          }
          events.onTurnEnded({ kind: "aborted" });
          return true;
        },

        async dispose(): Promise<void> {
          if (disposed) return;
          disposed = true;
          if (activeRequestId) {
            mailbox.unwatch(activeRequestId);
            activeRequestId = null;
          }
          while (queuedTurns.length > 0) {
            const q = queuedTurns.shift();
            if (q) mailbox.unwatch(q.messageId);
          }
          await mailbox.release(bin);
        },
      };
    },
  };
}

import { execFile, spawn } from "node:child_process";
import { existsSync, constants as fsConstants, readdirSync } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

/**
 * Process boundary for DingTalk's `dws` CLI (`v1.0.61+`).
 *
 * This is the only module in `src/channels/dingtalk-personal/` that touches `node:child_process`.
 * Everything above depends on the injectable `DwsRunner` interface so unit tests run completely
 * offline without spawning real processes.
 */

export type DwsListenMode = "stream" | "poll";

export interface DwsListenConfig {
  readonly mode: DwsListenMode;
  readonly pollIntervalMs: number;
}

/** Default polling interval (1 minute). */
export const DEFAULT_POLL_INTERVAL_MS = 60_000;

/** Supported UI presets: 1m, 5m, 15m, 30m, 1h. */
export const POLL_INTERVAL_PRESETS_MS = [60_000, 300_000, 900_000, 1_800_000, 3_600_000] as const;

export interface DwsExecOptions {
  readonly timeoutMs?: number;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  /** When true, exit code 0 with non-JSON stdout resolves to `{ raw: stdout }` instead of throwing. */
  readonly allowNonJson?: boolean;
}

export interface DwsSpawnOptions {
  readonly cwd?: string;
}

export interface DwsStreamHandle {
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly pid: number | undefined;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: "error", listener: (error: Error) => void): this;
  /** Gracefully stops the stream process using SIGTERM (never SIGKILL). */
  stop(): Promise<void>;
}

export interface DwsRunner {
  findBinary(): Promise<string | undefined>;
  execJson<T = unknown>(args: readonly string[], options?: DwsExecOptions): Promise<T>;
  spawnStream(args: readonly string[], options?: DwsSpawnOptions): DwsStreamHandle;
  /** Optional installer for one-click onboarding (`npm install -g dingtalk-workspace-cli` or Homebrew). */
  installDws?(): Promise<void>;
  /** Optional helper to list direct child PIDs (handles Node wrapper -> vendor/dws binary). */
  listChildPids?(pid: number): Promise<readonly number[]>;
}

export interface DwsErrorPayload {
  readonly message: string | undefined;
  readonly category: string | undefined;
  readonly reason: string | undefined;
  readonly code: number | string | undefined;
  readonly retryable: boolean | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly nextRetryAt: string | undefined;
}

export interface DwsCliErrorInit {
  readonly message: string;
  readonly exitCode?: number | null;
  readonly stderr?: string;
  readonly stdout?: string;
  readonly category?: string | undefined;
  readonly reason?: string | undefined;
  readonly code?: number | string | undefined;
  readonly retryable?: boolean | undefined;
  readonly retryAfterSeconds?: number | undefined;
  readonly nextRetryAt?: string | undefined;
  readonly timedOut?: boolean;
}

export class DwsCliError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;
  readonly category: string | undefined;
  readonly reason: string | undefined;
  readonly code: number | string | undefined;
  readonly retryable: boolean | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly nextRetryAt: string | undefined;
  readonly timedOut: boolean;

  constructor(init: DwsCliErrorInit) {
    super(init.message);
    this.name = "DwsCliError";
    this.exitCode = init.exitCode ?? null;
    this.stderr = init.stderr ?? "";
    this.stdout = init.stdout ?? "";
    this.category = init.category;
    this.reason = init.reason;
    this.code = init.code;
    this.retryable = init.retryable;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.nextRetryAt = init.nextRetryAt;
    this.timedOut = init.timedOut ?? false;
  }
}

export interface FindBinaryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => Promise<boolean>;
  /** Injectable directory listing for deterministic tests (e.g. `~/.nvm/versions/node`). */
  readonly listDir?: (dir: string) => readonly string[];
}

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_WAIT_MS = 5_000;
const MAX_EXEC_BUFFER_BYTES = 16 * 1024 * 1024;

/** Checks whether `candidate` is an existing executable (or readable file on Windows). */
async function defaultExists(candidate: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    await access(candidate, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Lists direct subdirectory names safely (used to probe `~/.nvm/versions/node` without spawning a shell). */
function defaultListDir(dir: string): readonly string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Sorts semver-like folder names (`v24.1.0`, `v22.22.1`) descending so the newest version is tried first. */
function compareVersionsDesc(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/i, "")
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/** Windows `.cmd`/`.bat` shims require `shell: true` on Node 20.12+/24+ (otherwise `spawn` throws `EINVAL`). */
export function needsWindowsCmdShell(binary: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(binary.trim());
}

/**
 * Resolves the `dws` executable path without spawning a subprocess.
 *
 * Order:
 * 1. `DWS_BIN` environment variable
 * 2. `~/.local/bin/dws` (or `dws.exe` on Windows — official installer target)
 * 3. Standard system locations (`/opt/homebrew/bin`, `/usr/local/bin`, Windows `%LOCALAPPDATA%\dws`)
 * 4. Common Node/package-manager global shims (nvm, fnm, volta, pnpm, mise, asdf, scoop, `%APPDATA%\npm`)
 * 5. Entries on `PATH` (`.exe` before `.cmd` on Windows)
 */
export async function findDwsBinary(options: FindBinaryOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const exists = options.exists ?? ((p: string) => defaultExists(p, platform));
  const listDir = options.listDir ?? defaultListDir;
  const isWin = platform === "win32";
  const binNames = isWin ? ["dws.exe", "dws.cmd"] : ["dws"];

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (p: string | undefined) => {
    if (!p) return;
    const trimmed = p.trim();
    if (!trimmed) return;
    const key = isWin ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };
  const addDir = (dir: string | undefined) => {
    const clean = dir?.trim();
    if (!clean) return;
    for (const name of binNames) add(join(clean, name));
  };

  add(env.DWS_BIN);
  addDir(join(home, ".local", "bin"));

  if (isWin) {
    if (env.LOCALAPPDATA) add(join(env.LOCALAPPDATA, "dws", "dws.exe"));
    // Prefer the native vendored exe from global npm install over `dws.cmd` when present.
    if (env.APPDATA) {
      add(join(env.APPDATA, "npm", "node_modules", "dingtalk-workspace-cli", "vendor", "dws.exe"));
      addDir(join(env.APPDATA, "npm"));
    }
    if (env.LOCALAPPDATA) addDir(join(env.LOCALAPPDATA, "pnpm"));
    addDir(env.PNPM_HOME);
    addDir(env.VOLTA_HOME ? join(env.VOLTA_HOME, "bin") : join(home, ".volta", "bin"));
    addDir(env.NVM_SYMLINK);
    addDir(join(home, "scoop", "shims"));
  } else {
    add("/opt/homebrew/bin/dws");
    add("/usr/local/bin/dws");
    if (env.LOCALAPPDATA) add(join(env.LOCALAPPDATA, "dws", "dws.exe"));
    addDir(env.VOLTA_HOME ? join(env.VOLTA_HOME, "bin") : join(home, ".volta", "bin"));
    addDir(env.PNPM_HOME);
    addDir(join(home, "Library", "pnpm"));
    addDir(join(home, ".local", "share", "pnpm"));
    addDir(join(home, ".npm-global", "bin"));
    addDir(join(home, ".asdf", "shims"));
    addDir(join(home, ".local", "share", "mise", "shims"));
    addDir(join(home, ".fnm", "current", "bin"));
    addDir(join(home, ".local", "share", "fnm", "current", "bin"));
    addDir(env.NVM_BIN);
    const nvmRoot = join(env.NVM_DIR?.trim() || join(home, ".nvm"), "versions", "node");
    const nvmVersions = [...listDir(nvmRoot)].filter((v) => v.startsWith("v")).sort(compareVersionsDesc);
    for (const version of nvmVersions) {
      add(join(nvmRoot, version, "bin", "dws"));
    }
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  const sep = isWin ? ";" : delimiter;
  for (const dir of pathEnv.split(sep)) {
    addDir(dir);
  }

  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

export interface BuildDwsExecEnvOptions {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly execPath?: string;
  /** Resolved `dws` binary path; its parent directory is included so sibling `node` resolves. */
  readonly binaryPath?: string;
}

/**
 * Augments the child process environment so `dws` (including npm-wrapped `#!/usr/bin/env node`
 * scripts launched from macOS Finder or Windows GUI with a minimal PATH) can always resolve `node` and `~/.local/bin`.
 */
export function buildDwsExecEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: BuildDwsExecEnvOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const execPath = options.execPath ?? process.execPath;
  const sep = platform === "win32" ? ";" : ":";
  const pathKey = platform === "win32" && "Path" in baseEnv && !("PATH" in baseEnv) ? "Path" : "PATH";
  const existing = (baseEnv[pathKey] ?? "")
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const seen = new Set(platform === "win32" ? existing.map((e) => e.toLowerCase()) : existing);

  const extras: string[] = [];
  const push = (dir: string | undefined) => {
    const clean = dir?.trim();
    if (!clean) return;
    const key = platform === "win32" ? clean.toLowerCase() : clean;
    if (seen.has(key)) return;
    seen.add(key);
    extras.push(clean);
  };

  if (options.binaryPath && (options.binaryPath.includes("/") || options.binaryPath.includes("\\"))) {
    push(dirname(options.binaryPath));
  }
  if (execPath) push(dirname(execPath));
  push(join(home, ".local", "bin"));
  if (platform === "win32") {
    if (baseEnv.LOCALAPPDATA) {
      push(join(baseEnv.LOCALAPPDATA, "dws"));
      push(join(baseEnv.LOCALAPPDATA, "pnpm"));
    }
    if (baseEnv.APPDATA) push(join(baseEnv.APPDATA, "npm"));
    push(join(home, ".volta", "bin"));
    if (baseEnv.NVM_SYMLINK) push(baseEnv.NVM_SYMLINK);
  } else {
    push("/opt/homebrew/bin");
    push("/usr/local/bin");
    push(join(home, ".volta", "bin"));
    push(join(home, "Library", "pnpm"));
    push(join(home, ".local", "share", "pnpm"));
  }

  return {
    ...baseEnv,
    [pathKey]: [...existing, ...extras].join(sep),
  };
}

/** Parses structured error metadata from `dws` JSON output or diagnostic key=value stderr lines. */
export function parseDwsErrorPayload(raw: string): DwsErrorPayload {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      message: undefined,
      category: undefined,
      reason: undefined,
      code: undefined,
      retryable: undefined,
      retryAfterSeconds: undefined,
      nextRetryAt: undefined,
    };
  }

  const parsed = extractJsonObject(trimmed);
  if (parsed) {
    const errObj = isRecord(parsed.error) ? parsed.error : parsed;
    const details = isRecord(errObj.details) ? errObj.details : undefined;
    const retryable =
      typeof errObj.retryable === "boolean"
        ? errObj.retryable
        : typeof details?.retryable === "boolean"
          ? details.retryable
          : undefined;
    const retryAfterSeconds = readNumber(
      errObj.retry_after_seconds ??
        errObj.retryAfterSeconds ??
        details?.retry_after_seconds ??
        details?.retryAfterSeconds,
    );
    const nextRetryAt = readString(
      errObj.next_retry_at ?? errObj.nextRetryAt ?? details?.next_retry_at ?? details?.nextRetryAt,
    );
    const reason = readString(errObj.reason ?? details?.reason);
    return {
      message: readString(errObj.message ?? errObj.hint),
      category: readString(errObj.category),
      reason,
      code: typeof errObj.code === "number" || typeof errObj.code === "string" ? errObj.code : undefined,
      retryable: reason === "terminal_hold" ? false : retryable,
      retryAfterSeconds,
      nextRetryAt,
    };
  }

  // Fallback: parse diagnostic key=value tokens from stderr text.
  const retryMatch = /\bretryable=(true|false)\b/i.exec(trimmed);
  const afterMatch = /\bretry_after_seconds=(\d+(?:\.\d+)?)\b/i.exec(trimmed);
  const nextAtMatch = /\bnext_retry_at=([^\s,]+)/i.exec(trimmed);
  const terminalHold = /\bterminal_hold\b/i.test(trimmed);
  const retryable = terminalHold ? false : retryMatch ? (retryMatch[1] ?? "").toLowerCase() === "true" : undefined;

  return {
    message: trimmed
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)
      ?.trim(),
    category: undefined,
    reason: terminalHold ? "terminal_hold" : undefined,
    code: undefined,
    retryable,
    retryAfterSeconds: afterMatch ? Number(afterMatch[1]) : undefined,
    nextRetryAt: nextAtMatch?.[1],
  };
}

export interface CreateDwsRunnerOptions {
  /** Override binary path instead of resolving via `findDwsBinary`. */
  readonly binary?: string;
  /** Maximum time `stop()` waits after SIGTERM before resolving (still never sends SIGKILL). */
  readonly stopTimeoutMs?: number;
}

/** Default production `DwsRunner` backed by `node:child_process`. */
export function createDwsRunner(options: CreateDwsRunnerOptions = {}): DwsRunner {
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_WAIT_MS;
  let cachedBinary: string | undefined = options.binary;

  async function resolveBinary(): Promise<string> {
    if (cachedBinary) return cachedBinary;
    const found = await findDwsBinary();
    if (!found) {
      throw new DwsCliError({
        message: "dws CLI binary not found",
        reason: "dws_not_found",
        retryable: false,
      });
    }
    cachedBinary = found;
    return found;
  }

  return {
    async findBinary(): Promise<string | undefined> {
      if (options.binary) return options.binary;
      const found = await findDwsBinary();
      if (found) cachedBinary = found;
      return found;
    },

    async execJson<T = unknown>(args: readonly string[], execOptions: DwsExecOptions = {}): Promise<T> {
      const bin = await resolveBinary();
      const timeoutMs = execOptions.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
      return await new Promise<T>((resolve, reject) => {
        execFile(
          bin,
          [...args],
          {
            timeout: timeoutMs,
            maxBuffer: MAX_EXEC_BUFFER_BYTES,
            env: buildDwsExecEnv(process.env, { binaryPath: bin }),
            windowsHide: true,
            ...(needsWindowsCmdShell(bin) ? { shell: true } : {}),
            ...(execOptions.cwd ? { cwd: execOptions.cwd } : {}),
            ...(execOptions.signal ? { signal: execOptions.signal } : {}),
          },
          (error, stdout, stderr) => {
            const outStr = String(stdout ?? "");
            const errStr = String(stderr ?? "");
            if (error) {
              const errWithProps = error as NodeJS.ErrnoException & {
                killed?: boolean;
                code?: number | string;
              };
              const timedOut = errWithProps.killed === true && !execOptions.signal?.aborted;
              const payload = parseDwsErrorPayload(outStr || errStr);
              const fallbackPayload = payload.message ? payload : parseDwsErrorPayload(errStr);
              const exitCode = typeof errWithProps.code === "number" ? errWithProps.code : null;
              reject(
                new DwsCliError({
                  message:
                    fallbackPayload.message ??
                    (errStr.trim() || error.message || `dws exited with code ${exitCode ?? "unknown"}`),
                  exitCode,
                  stderr: errStr,
                  stdout: outStr,
                  category: fallbackPayload.category,
                  reason: fallbackPayload.reason,
                  code: fallbackPayload.code ?? (typeof errWithProps.code === "string" ? errWithProps.code : undefined),
                  retryable: timedOut ? false : fallbackPayload.retryable,
                  retryAfterSeconds: fallbackPayload.retryAfterSeconds,
                  nextRetryAt: fallbackPayload.nextRetryAt,
                  timedOut,
                }),
              );
              return;
            }

            const trimmed = outStr.trim();
            if (!trimmed) {
              resolve({} as T);
              return;
            }
            try {
              resolve(JSON.parse(trimmed) as T);
            } catch {
              const extracted = extractJsonObject(trimmed);
              if (extracted !== undefined) {
                resolve(extracted as T);
                return;
              }
              if (execOptions.allowNonJson) {
                resolve({ raw: trimmed } as T);
                return;
              }
              reject(
                new DwsCliError({
                  message: `dws returned invalid JSON: ${trimmed.slice(0, 200)}`,
                  exitCode: 0,
                  stderr: errStr,
                  stdout: outStr,
                  reason: "invalid_json",
                  retryable: false,
                }),
              );
            }
          },
        );
      });
    },

    spawnStream(args: readonly string[], spawnOptions: DwsSpawnOptions = {}): DwsStreamHandle {
      const bin =
        cachedBinary ??
        options.binary ??
        [
          process.env.DWS_BIN?.trim(),
          join(homedir(), ".local", "bin", process.platform === "win32" ? "dws.exe" : "dws"),
          ...(process.platform === "win32"
            ? [
                process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "dws", "dws.exe") : undefined,
                process.env.APPDATA
                  ? join(process.env.APPDATA, "npm", "node_modules", "dingtalk-workspace-cli", "vendor", "dws.exe")
                  : undefined,
                process.env.APPDATA ? join(process.env.APPDATA, "npm", "dws.cmd") : undefined,
              ]
            : ["/opt/homebrew/bin/dws", "/usr/local/bin/dws"]),
        ].find((p): p is string => Boolean(p && existsSync(p))) ??
        "dws";
      const child = spawn(bin, [...args], {
        stdio: ["pipe", "pipe", "pipe"],
        env: buildDwsExecEnv(process.env, { binaryPath: bin }),
        windowsHide: true,
        ...(needsWindowsCmdShell(bin) ? { shell: true } : {}),
        ...(spawnOptions.cwd ? { cwd: spawnOptions.cwd } : {}),
      });

      let exited = false;
      let stopPromise: Promise<void> | undefined;

      child.once("exit", () => {
        exited = true;
      });
      child.once("error", () => {
        exited = true;
      });

      const handle: DwsStreamHandle = {
        stdout: child.stdout,
        stderr: child.stderr,
        get pid() {
          return child.pid;
        },
        on(event: "exit" | "error", listener: (...listenerArgs: never[]) => void) {
          child.on(event, listener as (...a: unknown[]) => void);
          return handle;
        },
        once(event: "exit" | "error", listener: (...listenerArgs: never[]) => void) {
          child.once(event, listener as (...a: unknown[]) => void);
          return handle;
        },
        off(event: "exit" | "error", listener: (...listenerArgs: never[]) => void) {
          child.off(event, listener as (...a: unknown[]) => void);
          return handle;
        },
        stop(): Promise<void> {
          if (exited || child.exitCode !== null || child.signalCode !== null) {
            return Promise.resolve();
          }
          if (stopPromise) return stopPromise;
          stopPromise = new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolve();
            };
            child.once("exit", finish);
            child.once("error", finish);
            // Graceful stop only: close stdin and send SIGTERM. Never SIGKILL (it skips server unsubscribe).
            try {
              child.stdin.end();
            } catch {}
            try {
              child.kill("SIGTERM");
            } catch {
              finish();
              return;
            }
            const timer = setTimeout(finish, stopTimeoutMs);
            timer.unref();
          });
          return stopPromise;
        },
      };

      return handle;
    },

    async installDws(): Promise<void> {
      const installEnv: NodeJS.ProcessEnv = {
        ...buildDwsExecEnv(),
        DWS_NO_SKILLS: "1",
      };
      const runInstaller = (bin: string, args: readonly string[]): Promise<void> =>
        new Promise((resolve, reject) => {
          execFile(
            bin,
            [...args],
            {
              timeout: 300_000,
              maxBuffer: MAX_EXEC_BUFFER_BYTES,
              env: installEnv,
              windowsHide: true,
              ...(needsWindowsCmdShell(bin) ? { shell: true } : {}),
            },
            (error, stdout, stderr) => {
              if (error) {
                const detail = String(stderr ?? "").trim() || String(stdout ?? "").trim() || error.message;
                reject(
                  new DwsCliError({
                    message: detail || `Failed to run ${bin}`,
                    stderr: String(stderr ?? ""),
                    stdout: String(stdout ?? ""),
                    reason: "install_failed",
                    retryable: true,
                  }),
                );
                return;
              }
              resolve();
            },
          );
        });

      const candidates: Array<{ bin: string; args: readonly string[] }> = [];
      if (process.platform === "win32") {
        const psExe = process.env.SystemRoot
          ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
          : "powershell.exe";
        candidates.push({
          bin: existsSync(psExe) ? psExe : "powershell.exe",
          args: [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "$env:DWS_NO_SKILLS='1'; irm https://raw.githubusercontent.com/DingTalk-Real-AI/dingtalk-workspace-cli/main/scripts/install.ps1 | iex",
          ],
        });
        candidates.push({ bin: "npm.cmd", args: ["install", "-g", "dingtalk-workspace-cli"] });
      } else {
        // Official zero-dependency native installer: writes `~/.local/bin/dws`, needs no Homebrew/Node/root,
        // and auto-falls back to Gitee on mainland China networks.
        candidates.push({
          bin: "/bin/sh",
          args: [
            "-c",
            "curl -fsSL https://raw.githubusercontent.com/DingTalk-Real-AI/dingtalk-workspace-cli/main/scripts/install.sh | DWS_NO_SKILLS=1 sh",
          ],
        });
        const npmBin = existsSync("/opt/homebrew/bin/npm")
          ? "/opt/homebrew/bin/npm"
          : existsSync("/usr/local/bin/npm")
            ? "/usr/local/bin/npm"
            : "npm";
        candidates.push({ bin: npmBin, args: ["install", "-g", "dingtalk-workspace-cli"] });
      }

      let lastErr: unknown;
      for (const candidate of candidates) {
        try {
          await runInstaller(candidate.bin, candidate.args);
          cachedBinary = undefined;
          const found = await findDwsBinary();
          if (found) {
            cachedBinary = found;
            return;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      throw (
        lastErr ??
        new DwsCliError({
          message: "dws installation finished but binary was not found on PATH",
          reason: "install_failed",
          retryable: true,
        })
      );
    },

    async listChildPids(pid: number): Promise<readonly number[]> {
      if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return [];
      const pgrepCmd = existsSync("/usr/bin/pgrep") ? "/usr/bin/pgrep" : "pgrep";
      const directChildren = (parent: number): Promise<number[]> =>
        new Promise((resolve) => {
          execFile(pgrepCmd, ["-P", String(parent)], { timeout: 5_000 }, (error, stdout) => {
            if (error) {
              resolve([]);
              return;
            }
            const pids = String(stdout ?? "")
              .split(/\s+/)
              .map((tok) => Number(tok))
              .filter((n) => Number.isInteger(n) && n > 0);
            resolve(pids);
          });
        });
      // Walk up to 4 levels deep so version-manager shims (dws -> node -> vendor/dws) are covered.
      const seen = new Set<number>();
      let frontier = [pid];
      for (let depth = 0; depth < 4 && frontier.length > 0; depth++) {
        const next: number[] = [];
        for (const p of frontier) {
          for (const child of await directChildren(p)) {
            if (child !== pid && !seen.has(child)) {
              seen.add(child);
              next.push(child);
            }
          }
        }
        frontier = next;
      }
      return [...seen];
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function extractJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const direct = JSON.parse(text) as unknown;
    if (isRecord(direct)) return direct;
  } catch {}

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const sliced = JSON.parse(text.slice(start, end + 1)) as unknown;
      if (isRecord(sliced)) return sliced;
    } catch {}
  }
  return undefined;
}

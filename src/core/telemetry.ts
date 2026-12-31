import { createHash } from "node:crypto";

/**
 * The anonymous daily usage ping (docs/spec.md 9.6): at most once per UTC day, `mingle start`
 * posts five public fields to mingle.build so the maintainers know how many people use Mingle,
 * on which versions and systems. Nothing else is sent: no names, paths, host names, chats,
 * environment variables or keys, and the receiving Worker never records the IP address.
 *
 * The payload is built only by `pingPayload`, from a fixed list of fields, each of which is
 * checked against a small set of allowed values. The owner sees the exact JSON in Settings and
 * with `mingle telemetry`, and can turn it off there, or with DO_NOT_TRACK=1 / MINGLE_TELEMETRY=0.
 */

export const PING_URL = "https://mingle.build/ping";

export type TelemetryMode = "desktop" | "cli";
export type TelemetryOs = "darwin" | "win32" | "linux" | "other";
export type TelemetryArch = "arm64" | "x64" | "other";

export interface PingPayload {
  readonly v: 1;
  readonly anonId: string;
  readonly version: string;
  readonly os: TelemetryOs;
  readonly arch: TelemetryArch;
  readonly mode: TelemetryMode;
}

/** Why the ping is off regardless of the owner's switch. */
export type TelemetryBlock = "test" | "do_not_track" | "mingle_telemetry";

const FIRST_CHECK_MS = 3 * 60_000;
const CHECK_EVERY_MS = 60 * 60_000;
const TIMEOUT_MS = 5_000;

/** `YYYY-MM-DD` in UTC. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `YYYY-MM` in UTC. */
export function utcMonth(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

/**
 * The anonymous id: sha256 of the local random secret and the UTC month. Stable within a month,
 * so a month's daily and monthly actives can be counted; unrelated across months, so no device
 * can be followed from one month to the next. Built from the random secret alone, never from
 * anything about the machine.
 */
export function anonId(secret: string, ms: number): string {
  return createHash("sha256")
    .update(`${secret}:${utcMonth(ms)}`)
    .digest("hex");
}

export function pingOs(platform: string): TelemetryOs {
  return platform === "darwin" || platform === "win32" || platform === "linux" ? platform : "other";
}

export function pingArch(arch: string): TelemetryArch {
  return arch === "arm64" || arch === "x64" ? arch : "other";
}

/** A semantic version, or "0.0.0" when it is anything else, so the field can carry nothing more. */
export function pingVersion(version: string): string {
  return /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,24})?$/.test(version) ? version : "0.0.0";
}

/** The ping, field by field. Nothing else ever goes into it. */
export function pingPayload(input: {
  readonly secret: string;
  readonly now: number;
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly mode: TelemetryMode;
}): PingPayload {
  return {
    v: 1,
    anonId: anonId(input.secret, input.now),
    version: pingVersion(input.version),
    os: pingOs(input.platform),
    arch: pingArch(input.arch),
    mode: input.mode === "desktop" ? "desktop" : "cli",
  };
}

/** Whether the environment turns the ping off: tests and CI, DO_NOT_TRACK, MINGLE_TELEMETRY. */
export function telemetryBlock(env: Readonly<Record<string, string | undefined>>): TelemetryBlock | null {
  if (env.NODE_ENV === "test" || env.VITEST || env.CI) return "test";
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (dnt === "1" || dnt === "true") return "do_not_track";
  const own = env.MINGLE_TELEMETRY?.trim().toLowerCase();
  if (own === "0" || own === "false" || own === "off") return "mingle_telemetry";
  return null;
}

/** What `/v1/admin/telemetry` and `mingle telemetry` show. */
export interface TelemetryView {
  /** Whether a ping will actually be sent. */
  readonly active: boolean;
  /** The owner's switch. */
  readonly enabled: boolean;
  /** Set when the environment turns it off whatever the switch says. */
  readonly blockedBy: TelemetryBlock | null;
  readonly url: string;
  /** Exactly what today's ping sends. */
  readonly payload: PingPayload;
  readonly lastDay: string | null;
}

export interface TelemetryStore {
  telemetry(): { readonly secret: string; readonly enabled: boolean; readonly lastDay: string | null };
  setTelemetryEnabled(enabled: boolean): unknown;
  setTelemetryDay(day: string): void;
}

export interface TelemetryDeps {
  readonly store: TelemetryStore;
  readonly version: string;
  readonly mode: TelemetryMode;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
  readonly arch?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly firstCheckMs?: number;
  readonly checkEveryMs?: number;
  readonly timeoutMs?: number;
}

/**
 * Sends the ping from the long-running `mingle start` process only. The first check is a few
 * minutes after start, then one an hour; each sends only if today has not had an accepted ping.
 * Failures are silent: no retry beyond the next hourly check, no error, no log line.
 */
export class Telemetry {
  private readonly deps: TelemetryDeps;
  private firstTimer: NodeJS.Timeout | undefined;
  private everyTimer: NodeJS.Timeout | undefined;
  private sending = false;

  constructor(deps: TelemetryDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private env(): Readonly<Record<string, string | undefined>> {
    return this.deps.env ?? process.env;
  }

  view(): TelemetryView {
    const state = this.deps.store.telemetry();
    const blockedBy = telemetryBlock(this.env());
    return {
      active: state.enabled && blockedBy === null,
      enabled: state.enabled,
      blockedBy,
      url: PING_URL,
      payload: pingPayload({
        secret: state.secret,
        now: this.now(),
        version: this.deps.version,
        platform: this.deps.platform ?? process.platform,
        arch: this.deps.arch ?? process.arch,
        mode: this.deps.mode,
      }),
      lastDay: state.lastDay,
    };
  }

  setEnabled(enabled: boolean): TelemetryView {
    this.deps.store.setTelemetryEnabled(enabled);
    return this.view();
  }

  start(): void {
    this.stop();
    this.firstTimer = setTimeout(() => void this.check(), this.deps.firstCheckMs ?? FIRST_CHECK_MS);
    this.everyTimer = setInterval(() => void this.check(), this.deps.checkEveryMs ?? CHECK_EVERY_MS);
    this.firstTimer.unref();
    this.everyTimer.unref();
  }

  stop(): void {
    clearTimeout(this.firstTimer);
    clearInterval(this.everyTimer);
    this.firstTimer = undefined;
    this.everyTimer = undefined;
  }

  /** One check: send today's ping if it is on and today has none yet. Never throws. */
  async check(): Promise<"sent" | "skipped" | "failed"> {
    if (this.sending) return "skipped";
    this.sending = true;
    try {
      const view = this.view();
      const today = utcDay(this.now());
      if (!view.active || view.lastDay === today) return "skipped";
      const send = this.deps.fetch ?? fetch;
      const response = await send(PING_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(view.payload),
        signal: AbortSignal.timeout(this.deps.timeoutMs ?? TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) return "failed";
      this.deps.store.setTelemetryDay(today);
      return "sent";
    } catch {
      return "failed";
    } finally {
      this.sending = false;
    }
  }
}

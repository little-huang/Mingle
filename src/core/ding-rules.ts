/**
 * Configurable DingTalk listening, trigger, noise-filtering, outbound guard, reply-watch,
 * and watchdog rules for Mingle Ding. Pure data types and functions with zero I/O.
 */

export type ListenMode = "stream" | "poll";
export type OutboundPolicyMode = "auto" | "draft" | "nosend" | "exclude";
export type FollowUpUrgency = "off" | "urgent" | "normal" | "low";

export interface WorkHoursWindow {
  /** Start time in 24h HH:MM format (e.g. "09:00"). */
  readonly start: string;
  /** End time in 24h HH:MM format (e.g. "12:00"). */
  readonly end: string;
}

export interface DingRulesConfig {
  readonly listen: {
    readonly mode: ListenMode;
    /** Poll cadence in minutes when mode === "poll" (or when stream falls back to poll). */
    readonly intervalMinutes: number;
    /** Fall back to interval polling automatically when personal stream permission is unavailable. */
    readonly fallbackToPoll: boolean;
    /** Restrict non-urgent triggers and follow-ups to configured work hours. */
    readonly workHoursOnly: boolean;
    /** ISO/JS weekdays (0 = Sun, 1 = Mon ... 6 = Sat). Default Mon-Fri [1,2,3,4,5]. */
    readonly workDays: readonly number[];
    readonly workWindows: readonly WorkHoursWindow[];
  };
  readonly triggers: {
    readonly atMe: boolean;
    readonly quoteMe: boolean;
    readonly directMessage: boolean;
    readonly atAll: boolean;
    /** In small groups (<= smallGroupMaxUsers humans), treat messages without @ as addressed. */
    readonly smallGroupAuto: boolean;
    readonly smallGroupMaxUsers: number;
    /** Extra names / nicknames that count as @-ing the owner (e.g. flower name). */
    readonly ownerAliases: readonly string[];
  };
  readonly noise: {
    readonly ignoreAcks: boolean;
    readonly ackWords: readonly string[];
    /** Messages older than this many hours are kept for digest only and never auto-replied. */
    readonly staleHours: number;
    /** If the owner sent a substantive text message after an inbound message, treat as taken. */
    readonly skipIfOwnerRepliedText: boolean;
    /** An emoji reaction from the owner (e.g. 👌) means "seen", not "finished": keep tracking. */
    readonly keepIfOwnerOnlyReacted: boolean;
  };
  readonly outbound: {
    readonly defaultNewGroupMode: OutboundPolicyMode;
    readonly defaultNewDmMode: OutboundPolicyMode;
    /** Block sending to a group if its live member list cannot be verified while a blacklist exists. */
    readonly failClosedOnUnknownMembers: boolean;
    /** Block group sends containing plain-text @words that did not resolve to a real member. */
    readonly blockPlainAt: boolean;
    /** Words or names that must never appear in outbound messages. */
    readonly bannedWords: readonly string[];
    /** Show DingTalk's "通过 AI 发送" badge on personal-account sends. */
    readonly aiTag: boolean;
    /** Prefer DingTalk quote-reply for plain-text replies when no mentions or files are attached. */
    readonly preferQuoteReply: boolean;
    /** Plain-language style guidance appended to the agent's instructions. */
    readonly styleHint: string;
  };
  readonly replyWatch: {
    readonly enabled: boolean;
    readonly defaultUrgency: FollowUpUrgency;
    readonly defaultAckCompletes: boolean;
    readonly maxChases: number;
    readonly backoffMinutes: readonly number[];
  };
  readonly extraSources: {
    /** Read-only DingTalk AI minutes check interval in minutes (0 = off). */
    readonly minutesIntervalMinutes: number;
    /** Read-only DingTalk todo check interval in minutes (0 = off). */
    readonly todoIntervalMinutes: number;
  };
  readonly watchdog: {
    readonly enabled: boolean;
    /** Remind the main session if all line tasks for a chat finished with no wrap-up reply. */
    readonly wrapupGraceMinutes: number;
    /** Periodic DWS backfill scan interval for missed group @-mentions (0 = off). */
    readonly missedMentionScanMinutes: number;
  };
}

export const LISTEN_INTERVAL_PRESETS = [1, 5, 15, 30, 60] as const;

export const DEFAULT_ACK_WORDS: readonly string[] = [
  "ok",
  "okok",
  "okk",
  "好",
  "好的",
  "好滴",
  "嗯",
  "嗯嗯",
  "收到",
  "收到了",
  "明白",
  "明白了",
  "了解",
  "知道了",
  "我看看",
  "我看下",
  "我处理一下",
  "我处理下",
  "1",
  "👌",
  "👍",
];

export const DEFAULT_BACKOFF_MINUTES: readonly number[] = [1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50, 60];

export const DEFAULT_WORK_WINDOWS: readonly WorkHoursWindow[] = [
  { start: "09:00", end: "12:00" },
  { start: "13:00", end: "18:00" },
];

export const FOLLOW_UP_THRESHOLDS_HOURS: Readonly<Record<Exclude<FollowUpUrgency, "off">, readonly [number, number]>> =
  {
    urgent: [1, 2],
    normal: [4, 8],
    low: [8, 16],
  };

export function defaultDingRulesConfig(): DingRulesConfig {
  return {
    listen: {
      mode: "stream",
      intervalMinutes: 5,
      fallbackToPoll: true,
      workHoursOnly: false,
      workDays: [1, 2, 3, 4, 5],
      workWindows: DEFAULT_WORK_WINDOWS,
    },
    triggers: {
      atMe: true,
      quoteMe: true,
      directMessage: true,
      atAll: true,
      smallGroupAuto: true,
      smallGroupMaxUsers: 2,
      ownerAliases: [],
    },
    noise: {
      ignoreAcks: true,
      ackWords: [...DEFAULT_ACK_WORDS],
      staleHours: 24,
      skipIfOwnerRepliedText: true,
      keepIfOwnerOnlyReacted: true,
    },
    outbound: {
      defaultNewGroupMode: "draft",
      defaultNewDmMode: "draft",
      failClosedOnUnknownMembers: true,
      blockPlainAt: true,
      bannedWords: [],
      aiTag: true,
      preferQuoteReply: true,
      styleHint: "用大白话先说结论，群消息尽量不超过 5 行，重要进展先核对再发。",
    },
    replyWatch: {
      enabled: true,
      defaultUrgency: "normal",
      defaultAckCompletes: false,
      maxChases: 2,
      backoffMinutes: [...DEFAULT_BACKOFF_MINUTES],
    },
    extraSources: {
      minutesIntervalMinutes: 0,
      todoIntervalMinutes: 0,
    },
    watchdog: {
      enabled: true,
      wrapupGraceMinutes: 15,
      missedMentionScanMinutes: 5,
    },
  };
}

function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function asInt(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function asStringList(v: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(v)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function asPolicyMode(v: unknown, fallback: OutboundPolicyMode): OutboundPolicyMode {
  return v === "auto" || v === "draft" || v === "nosend" || v === "exclude" ? v : fallback;
}

function asUrgency(v: unknown, fallback: FollowUpUrgency): FollowUpUrgency {
  return v === "off" || v === "urgent" || v === "normal" || v === "low" ? v : fallback;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseMinutes(hhmm: string): number | undefined {
  const m = HHMM.exec(hhmm.trim());
  if (!m) return undefined;
  return Number(m[1]) * 60 + Number(m[2]);
}

function asWindows(v: unknown, fallback: readonly WorkHoursWindow[]): WorkHoursWindow[] {
  if (!Array.isArray(v)) return [...fallback];
  const out: WorkHoursWindow[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const raw = item as { start?: unknown; end?: unknown };
    if (typeof raw.start !== "string" || typeof raw.end !== "string") continue;
    const s = parseMinutes(raw.start);
    const e = parseMinutes(raw.end);
    if (s === undefined || e === undefined || s >= e) continue;
    out.push({ start: raw.start.trim(), end: raw.end.trim() });
  }
  return out.length ? out : [...fallback];
}

function asWorkDays(v: unknown, fallback: readonly number[]): number[] {
  if (!Array.isArray(v)) return [...fallback];
  const days = [
    ...new Set(v.filter((d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6)),
  ].sort();
  return days.length ? days : [...fallback];
}

function asBackoff(v: unknown, fallback: readonly number[]): number[] {
  if (!Array.isArray(v)) return [...fallback];
  const out = v
    .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 1 && n <= 1440)
    .map((n) => Math.round(n));
  return out.length ? out : [...fallback];
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Merge untrusted input with defaults (or a previous valid config), clamping every field at the boundary. */
export function normalizeDingRulesConfig(
  raw: unknown,
  base: DingRulesConfig = defaultDingRulesConfig(),
): DingRulesConfig {
  const root = obj(raw);
  const listen = obj(root.listen);
  const triggers = obj(root.triggers);
  const noise = obj(root.noise);
  const outbound = obj(root.outbound);
  const replyWatch = obj(root.replyWatch);
  const extraSources = obj(root.extraSources);
  const watchdog = obj(root.watchdog);

  return {
    listen: {
      mode: listen.mode === "stream" || listen.mode === "poll" ? listen.mode : base.listen.mode,
      intervalMinutes: asInt(listen.intervalMinutes, base.listen.intervalMinutes, 1, 1440),
      fallbackToPoll: asBool(listen.fallbackToPoll, base.listen.fallbackToPoll),
      workHoursOnly: asBool(listen.workHoursOnly, base.listen.workHoursOnly),
      workDays: asWorkDays(listen.workDays, base.listen.workDays),
      workWindows: asWindows(listen.workWindows, base.listen.workWindows),
    },
    triggers: {
      atMe: asBool(triggers.atMe, base.triggers.atMe),
      quoteMe: asBool(triggers.quoteMe, base.triggers.quoteMe),
      directMessage: asBool(triggers.directMessage, base.triggers.directMessage),
      atAll: asBool(triggers.atAll, base.triggers.atAll),
      smallGroupAuto: asBool(triggers.smallGroupAuto, base.triggers.smallGroupAuto),
      smallGroupMaxUsers: asInt(triggers.smallGroupMaxUsers, base.triggers.smallGroupMaxUsers, 2, 10),
      ownerAliases: asStringList(triggers.ownerAliases, base.triggers.ownerAliases),
    },
    noise: {
      ignoreAcks: asBool(noise.ignoreAcks, base.noise.ignoreAcks),
      ackWords: asStringList(noise.ackWords, base.noise.ackWords),
      staleHours: asInt(noise.staleHours, base.noise.staleHours, 1, 168),
      skipIfOwnerRepliedText: asBool(noise.skipIfOwnerRepliedText, base.noise.skipIfOwnerRepliedText),
      keepIfOwnerOnlyReacted: asBool(noise.keepIfOwnerOnlyReacted, base.noise.keepIfOwnerOnlyReacted),
    },
    outbound: {
      defaultNewGroupMode: asPolicyMode(outbound.defaultNewGroupMode, base.outbound.defaultNewGroupMode),
      defaultNewDmMode: asPolicyMode(outbound.defaultNewDmMode, base.outbound.defaultNewDmMode),
      failClosedOnUnknownMembers: asBool(outbound.failClosedOnUnknownMembers, base.outbound.failClosedOnUnknownMembers),
      blockPlainAt: asBool(outbound.blockPlainAt, base.outbound.blockPlainAt),
      bannedWords: asStringList(outbound.bannedWords, base.outbound.bannedWords),
      aiTag: asBool(outbound.aiTag, base.outbound.aiTag),
      preferQuoteReply: asBool(outbound.preferQuoteReply, base.outbound.preferQuoteReply),
      styleHint:
        typeof outbound.styleHint === "string" ? outbound.styleHint.trim().slice(0, 1000) : base.outbound.styleHint,
    },
    replyWatch: {
      enabled: asBool(replyWatch.enabled, base.replyWatch.enabled),
      defaultUrgency: asUrgency(replyWatch.defaultUrgency, base.replyWatch.defaultUrgency),
      defaultAckCompletes: asBool(replyWatch.defaultAckCompletes, base.replyWatch.defaultAckCompletes),
      maxChases: asInt(replyWatch.maxChases, base.replyWatch.maxChases, 0, 5),
      backoffMinutes: asBackoff(replyWatch.backoffMinutes, base.replyWatch.backoffMinutes),
    },
    extraSources: {
      minutesIntervalMinutes: asInt(
        extraSources.minutesIntervalMinutes,
        base.extraSources.minutesIntervalMinutes,
        0,
        1440,
      ),
      todoIntervalMinutes: asInt(extraSources.todoIntervalMinutes, base.extraSources.todoIntervalMinutes, 0, 1440),
    },
    watchdog: {
      enabled: asBool(watchdog.enabled, base.watchdog.enabled),
      wrapupGraceMinutes: asInt(watchdog.wrapupGraceMinutes, base.watchdog.wrapupGraceMinutes, 1, 120),
      missedMentionScanMinutes: asInt(
        watchdog.missedMentionScanMinutes,
        base.watchdog.missedMentionScanMinutes,
        0,
        120,
      ),
    },
  };
}

/** Whether a message text is purely an acknowledgement (e.g. "收到", "ok", "👌"). */
export function isAckMessage(text: string, ackWords: readonly string[]): boolean {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/^[~～!！。.,，、\s]+|[~～!！。.,，、\s]+$/g, "");
  if (!cleaned) return false;
  return ackWords.some((w) => w.trim().toLowerCase() === cleaned);
}

/** Whether a message is older than the configured stale window (keep for digest, never auto-send). */
export function isStaleMessage(sentAtMs: number, nowMs: number, staleHours: number): boolean {
  if (staleHours <= 0) return false;
  return nowMs - sentAtMs > staleHours * 3_600_000;
}

/** Whether a timestamp falls inside the configured work days and time windows (local clock). */
export function isWithinWorkHours(at: Date, workDays: readonly number[], windows: readonly WorkHoursWindow[]): boolean {
  if (!workDays.includes(at.getDay())) return false;
  const mins = at.getHours() * 60 + at.getMinutes();
  for (const w of windows) {
    const start = parseMinutes(w.start);
    const end = parseMinutes(w.end);
    if (start !== undefined && end !== undefined && mins >= start && mins < end) return true;
  }
  return false;
}

/** Total working-hour milliseconds elapsed between `fromMs` and `toMs` (local clock). */
export function workHoursElapsedMs(
  fromMs: number,
  toMs: number,
  workDays: readonly number[],
  windows: readonly WorkHoursWindow[],
): number {
  if (toMs <= fromMs || !workDays.length || !windows.length) return 0;
  const parsed = windows
    .map((w) => ({ start: parseMinutes(w.start), end: parseMinutes(w.end) }))
    .filter(
      (w): w is { start: number; end: number } => w.start !== undefined && w.end !== undefined && w.start < w.end,
    );
  if (!parsed.length) return 0;
  let total = 0;
  const dayStart = new Date(fromMs);
  dayStart.setHours(0, 0, 0, 0);
  const endDay = new Date(toMs);
  endDay.setHours(0, 0, 0, 0);
  for (
    const cursor = new Date(dayStart.getTime());
    cursor.getTime() <= endDay.getTime();
    cursor.setDate(cursor.getDate() + 1)
  ) {
    if (!workDays.includes(cursor.getDay())) continue;
    const base = cursor.getTime();
    for (const w of parsed) {
      const ws = base + w.start * 60_000;
      const we = base + w.end * 60_000;
      const overlapStart = Math.max(fromMs, ws);
      const overlapEnd = Math.min(toMs, we);
      if (overlapEnd > overlapStart) total += overlapEnd - overlapStart;
    }
  }
  return total;
}

/** Whether a reply-watch item is due for its next work-hour follow-up chase. */
export function shouldChaseReplyWatch(input: {
  readonly urgency: FollowUpUrgency;
  readonly chaseCount: number;
  readonly maxChases: number;
  readonly lastActivityAt: number;
  readonly nowMs: number;
  readonly workDays: readonly number[];
  readonly workWindows: readonly WorkHoursWindow[];
}): "none" | "chase" | "escalate" {
  if (input.urgency === "off") return "none";
  if (!isWithinWorkHours(new Date(input.nowMs), input.workDays, input.workWindows)) return "none";
  const [firstHours, secondHours] = FOLLOW_UP_THRESHOLDS_HOURS[input.urgency];
  const thresholdHours = input.chaseCount === 0 ? firstHours : secondHours;
  const elapsedHours =
    workHoursElapsedMs(input.lastActivityAt, input.nowMs, input.workDays, input.workWindows) / 3_600_000;
  if (elapsedHours < thresholdHours) return "none";
  return input.chaseCount < input.maxChases ? "chase" : "escalate";
}

/** Find any banned words appearing in outbound message text (case-insensitive). */
export function findBannedWords(text: string, bannedWords: readonly string[]): string[] {
  if (!text || !bannedWords.length) return [];
  const lower = text.toLowerCase();
  const hits: string[] = [];
  for (const raw of bannedWords) {
    const word = raw.trim();
    if (word && lower.includes(word.toLowerCase())) hits.push(word);
  }
  return hits;
}

export const RULES_PRESET_SCHEMA = "mingle-ding-rules/v1" as const;

export interface DingRulesPreset {
  readonly schema: typeof RULES_PRESET_SCHEMA;
  readonly name?: string;
  readonly exportedAt: string;
  readonly config: DingRulesConfig;
}

/**
 * Export a sanitized, shareable rule preset for colleagues:
 * strips personal nicknames (`ownerAliases`) and local private banned words,
 * and never includes chat IDs, blocked contacts, or account credentials.
 */
export function exportSanitizedPreset(config: DingRulesConfig, name?: string): DingRulesPreset {
  return {
    schema: RULES_PRESET_SCHEMA,
    ...(name?.trim() ? { name: name.trim() } : {}),
    exportedAt: new Date().toISOString(),
    config: {
      ...config,
      triggers: {
        ...config.triggers,
        ownerAliases: [],
      },
      outbound: {
        ...config.outbound,
        bannedWords: [],
      },
    },
  };
}

/**
 * Parse an imported rule preset and merge into the agent's current config,
 * preserving the local user's own `ownerAliases` and `bannedWords`.
 */
export function parseRulesPreset(raw: unknown, current: DingRulesConfig): DingRulesConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const source =
    record.schema === RULES_PRESET_SCHEMA &&
    record.config &&
    typeof record.config === "object" &&
    !Array.isArray(record.config)
      ? record.config
      : record.listen || record.triggers || record.noise || record.outbound || record.replyWatch
        ? record
        : undefined;
  if (!source) return undefined;
  const merged = normalizeDingRulesConfig(source, current);
  return {
    ...merged,
    triggers: {
      ...merged.triggers,
      ownerAliases: current.triggers.ownerAliases,
    },
    outbound: {
      ...merged.outbound,
      bannedWords: current.outbound.bannedWords,
    },
  };
}

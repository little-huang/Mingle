import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute } from "node:path";
import { MingleError } from "../../core/errors.ts";
import type {
  BotIdentity,
  Capabilities,
  Channel,
  ChannelConnection,
  ChannelEvents,
  ChannelSetup,
  ChatRef,
  Credentials,
  Degradation,
  InboundAttachment,
  InboundMessage,
  OnboardingEvent,
  OutboundMessage,
  Platform,
  Sender,
  SendResult,
} from "../channel.ts";
import { withTextSent } from "../channel.ts";
import { mentionSpots, renderMentions } from "../mention.ts";
import {
  createDwsRunner,
  DEFAULT_POLL_INTERVAL_MS,
  DwsCliError,
  type DwsListenConfig,
  type DwsListenMode,
  type DwsRunner,
  type DwsStreamHandle,
  parseDwsErrorPayload,
} from "./dws-cli.ts";
import {
  decodeAttachmentHandle,
  EventDeduper,
  parseDwsEventLine,
  parsePolledMessage,
  STREAM_EVENT_AT,
  STREAM_EVENT_GROUP_ALL,
  STREAM_EVENT_O2O_ALL,
} from "./parser.ts";

/**
 * DingTalk Personal Account adapter powered by DingTalk's official `dws` CLI (`v1.0.61+`).
 *
 * Supports two receive modes switchable at runtime via `updateListenConfig()`:
 * - `stream`: real-time `dws event consume` over the personal Stream bus, gated on `[event] ready`
 *   with the `0/2/1` subscription retry budget and automatic fallback to `poll` on permanent failure.
 * - `poll`: bounded interval polling (`1m / 5m / 15m / 30m / 1h`) using `dws chat +chat-messages`
 *   with a 2-minute overlap window and fail-closed cursor advancement (`complete === true && hasMore === false`).
 */

export const DWS_STREAM_EVENTS = [STREAM_EVENT_GROUP_ALL, STREAM_EVENT_O2O_ALL, STREAM_EVENT_AT] as const;

const POLL_OVERLAP_MS = 2 * 60_000;
const DEFAULT_COALESCE_WINDOW_MS = 150;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_DELAY_MS = 2_000;
const DEFAULT_STREAM_HEALTH_INTERVAL_MS = 10 * 60_000;
const DEFAULT_STREAM_HEALTH_RETRY_WAIT_MS = 60_000;
const MAX_POST_READY_BACKOFF_MS = 30_000;
const READY_LINE_PATTERN = /\[event\]\s+ready\b/;

/** Evaluates `dws event status --format json` to detect silently wedged personal streams. */
export function evaluateDwsStreamStatus(
  payload: unknown,
  targetPids: ReadonlySet<number>,
): { readonly ok: boolean; readonly detail: string } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, detail: "invalid status payload" };
  }
  const bus = (payload as Record<string, unknown>).bus;
  if (!bus || typeof bus !== "object" || Array.isArray(bus)) {
    return { ok: false, detail: "missing bus object" };
  }
  const busRec = bus as Record<string, unknown>;
  const entry = busRec.entry as Record<string, unknown> | undefined;
  const entryState = typeof entry?.state === "string" ? entry.state : undefined;
  if (entryState !== "running") {
    return { ok: false, detail: `bus entry state=${String(entryState)}` };
  }
  const live = busRec.live as Record<string, unknown> | undefined;
  if (!live || typeof live !== "object") {
    return { ok: false, detail: "bus live status unavailable" };
  }
  const sourceState = (live.source_state as Record<string, unknown> | undefined)?.state;
  if (sourceState !== "connected") {
    return { ok: false, detail: `source_state=${String(sourceState)}` };
  }
  if (targetPids.size === 0) {
    return { ok: true, detail: "ok bus=running src=connected" };
  }
  const consumers = Array.isArray(live.consumers) ? live.consumers : [];
  const gotEvents = new Set<string>();
  for (const item of consumers) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const pid = typeof rec.pid === "number" ? rec.pid : Number(rec.pid);
    if (!targetPids.has(pid)) continue;
    const types = Array.isArray(rec.event_types) ? rec.event_types : [];
    for (const t of types) {
      if (typeof t === "string") gotEvents.add(t);
    }
  }
  const missing = DWS_STREAM_EVENTS.filter((e) => !gotEvents.has(e));
  if (missing.length > 0) {
    return { ok: false, detail: `missing events=${missing.join(",")}` };
  }
  return { ok: true, detail: `ok bus=running src=connected events=${gotEvents.size}` };
}

const CAPABILITIES: Capabilities = {
  quoteReply: true,
  reactions: false,
  typingIndicator: false,
  fileUpload: true,
  fileDownload: true,
  listMembers: true,
  mentions: true,
  maxTextLength: 5000,
};

export interface DingtalkPersonalOptions {
  /** Injectable CLI runner (defaults to `createDwsRunner()`). */
  readonly runner?: DwsRunner;
  /** Initial listen mode and poll interval. Defaults to `{ mode: "stream", pollIntervalMs: 60_000 }`. */
  readonly listenConfig?: Partial<DwsListenConfig>;
  /** Clock source for deterministic tests. */
  readonly now?: () => number;
  /** Window (ms) to coalesce `group_all` + `at` for the same `message_id`. Default 150. */
  readonly coalesceWindowMs?: number;
  /** Timeout (ms) waiting for `[event] ready` on stderr. Default 15_000. */
  readonly readyTimeoutMs?: number;
  /** Default delay (ms) between retries when `dws` omits `retry_after_seconds`. Default 2_000. */
  readonly retryDelayMs?: number;
  /** Interval (ms) to run `dws event status --format json` self-health check while streaming. Default 10 min (0 disables). */
  readonly streamHealthIntervalMs?: number;
  /** Confirmation recheck delay (ms) after a first suspect health check before restarting stream. Default 60s. */
  readonly streamHealthRetryWaitMs?: number;
  /** Optional `dws --profile` target. */
  readonly profile?: string;
}

export interface DingtalkPersonalConnection extends ChannelConnection {
  /** Switches between `stream` and `poll` mode (or changes poll interval) without reconnecting the bot. */
  updateListenConfig(config: DwsListenConfig): void;
}

export type { DwsListenConfig, DwsListenMode, DwsRunner, DwsStreamHandle };

export function dingtalkPersonalChannel(options: DingtalkPersonalOptions = {}): Channel {
  const runner = options.runner ?? createDwsRunner();
  const now = options.now ?? Date.now;
  const coalesceWindowMs = Math.max(0, options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS);
  const readyTimeoutMs = Math.max(10, options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const streamHealthIntervalMs =
    options.streamHealthIntervalMs !== undefined
      ? Math.max(0, options.streamHealthIntervalMs)
      : DEFAULT_STREAM_HEALTH_INTERVAL_MS;
  const streamHealthRetryWaitMs = Math.max(10, options.streamHealthRetryWaitMs ?? DEFAULT_STREAM_HEALTH_RETRY_WAIT_MS);
  const defaultProfile = options.profile;

  const profileFlags = (profile?: string): string[] => {
    const p = profile ?? defaultProfile;
    return p ? ["--profile", p] : [];
  };

  const setup: ChannelSetup = {
    actions: ["install", "login"],

    async check() {
      const bin = await runner.findBinary().catch(() => undefined);
      if (!bin) {
        return {
          checks: [
            { id: "dws_installed", state: "missing" },
            { id: "dws_logged_in", state: "unknown" },
          ],
        };
      }
      const status = await readAuthStatus(runner, profileFlags());
      return {
        checks: [
          { id: "dws_installed", state: "ok" },
          { id: "dws_logged_in", state: status?.authenticated ? "ok" : "missing" },
        ],
      };
    },

    async act(action: string) {
      if (action === "install") {
        if (!runner.installDws) {
          throw new MingleError(
            "dws_install_failed",
            "automatic dws installation is not available in this environment",
          );
        }
        try {
          await runner.installDws();
        } catch (error) {
          throw classifyInstallError(error);
        }
        return;
      }
      if (action === "login") {
        const bin = await runner.findBinary().catch(() => undefined);
        if (!bin) {
          throw new MingleError("dws_not_found", "install dws first before signing in");
        }
        try {
          await runner.execJson(["auth", "login", "--yes", "--format", "json", ...profileFlags()], {
            timeoutMs: 180_000,
            allowNonJson: true,
          });
        } catch (error) {
          throw classifyLoginError(error);
        }
      }
    },
  };

  return {
    platform: "dingtalk-personal" as Platform,
    trust: "org",
    groupMessages: true,
    onboarding: { kind: "credentials", fields: [] },
    setup,

    async *onboard(input, signal): AsyncIterable<OnboardingEvent> {
      const profile = input?.profile ?? defaultProfile;
      const pFlags = profileFlags(profile);

      const bin = await runner.findBinary().catch(() => undefined);
      if (!bin) {
        yield { kind: "failed", code: "permission_missing" };
        return;
      }

      if (signal.aborted) {
        yield { kind: "failed", code: "cancelled" };
        return;
      }

      let auth = await readAuthStatus(runner, pFlags);
      if (!auth?.authenticated) {
        try {
          await runner.execJson(["auth", "login", "--yes", "--format", "json", ...pFlags], {
            timeoutMs: 180_000,
            signal,
            allowNonJson: true,
          });
        } catch (error) {
          if (signal.aborted) {
            yield { kind: "failed", code: "cancelled" };
            return;
          }
          yield { kind: "failed", code: mapOnboardingError(error) };
          return;
        }
        if (signal.aborted) {
          yield { kind: "failed", code: "cancelled" };
          return;
        }
        auth = await readAuthStatus(runner, pFlags);
      }

      if (!auth?.authenticated) {
        yield { kind: "failed", code: "not_signed_in" };
        return;
      }

      // Optionally enrich with openDingTalkId / userName via `dws contact user get-self`.
      const contact = await readSelfContact(runner, pFlags);
      const userId = auth.userId ?? contact?.userId ?? "";
      const openDingTalkId = auth.openDingTalkId ?? contact?.openDingTalkId ?? "";
      const userName = auth.userName ?? contact?.userName ?? (userId || openDingTalkId);
      const corpId = auth.corpId ?? "";
      const corpName = auth.corpName ?? "";

      const botId = openDingTalkId || userId;
      if (!botId) {
        yield { kind: "failed", code: "not_signed_in" };
        return;
      }

      const credentials: Record<string, string> = {
        userId,
        userName,
        corpId,
        corpName,
      };
      if (openDingTalkId) credentials.openDingTalkId = openDingTalkId;
      if (profile) credentials.profile = profile;

      const bot: BotIdentity = {
        id: botId,
        name: userName || botId,
        ...(openDingTalkId && userId && openDingTalkId !== userId ? { senderId: openDingTalkId } : {}),
      };

      yield {
        kind: "succeeded",
        credentials,
        bot,
        ownerId: botId,
      };
    },

    async connect(credentials: Credentials, events: ChannelEvents): Promise<DingtalkPersonalConnection> {
      // Pre-resolve the dws binary path before spawning stream subprocesses (critical for macOS Finder launches).
      await runner.findBinary().catch(() => undefined);
      const userId = credentials.userId ?? "";
      const openDingTalkId = credentials.openDingTalkId ?? "";
      const userName = credentials.userName ?? "";
      const profile = credentials.profile ?? defaultProfile;
      const pFlags = profileFlags(profile);

      const botId = openDingTalkId || userId || "dingtalk-personal";
      const botName = userName || botId;
      const bot: BotIdentity = {
        id: botId,
        name: botName,
        ...(openDingTalkId && userId && openDingTalkId !== userId ? { senderId: openDingTalkId } : {}),
      };

      const selfIds = new Set<string>([openDingTalkId, userId, botId].filter(Boolean));
      const parseAliases = (raw: string | undefined): string[] => {
        if (!raw) return [];
        try {
          const parsed: unknown = JSON.parse(raw);
          return Array.isArray(parsed)
            ? parsed.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            : [];
        } catch {
          return [];
        }
      };
      const baseSelfNames = [userName, botName].filter(Boolean);
      const selfNames = new Set<string>([...baseSelfNames, ...parseAliases(credentials.ownerAliases)]);
      const botIds = new Set<string>();
      const deduper = new EventDeduper();

      let listenConfig: DwsListenConfig = normalizeListenConfig(options.listenConfig, credentials);
      let fallbackToPoll = credentials.fallbackToPoll !== "false";
      let aiTagEnabled = credentials.aiTag !== "false";
      let preferQuoteReply = credentials.preferQuoteReply !== "false";
      let closed = false;
      let generation = 0;
      let activeStream: DwsStreamHandle | undefined;
      let readyTimer: NodeJS.Timeout | undefined;
      let retryTimer: NodeJS.Timeout | undefined;
      let pollTimer: NodeJS.Timeout | undefined;
      let healthTimer: NodeJS.Timeout | undefined;
      let polling = false;
      let pollStartedAt = now();

      const knownChats = new Map<string, ChatRef>();
      const chatCursors = new Map<string, number>();
      const pendingCoalesce = new Map<string, { msg: InboundMessage; timer: NodeJS.Timeout }>();

      const clearTimers = () => {
        if (readyTimer) {
          clearTimeout(readyTimer);
          readyTimer = undefined;
        }
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
        if (healthTimer) {
          clearTimeout(healthTimer);
          healthTimer = undefined;
        }
      };

      const clearCoalesce = () => {
        for (const entry of pendingCoalesce.values()) {
          clearTimeout(entry.timer);
        }
        pendingCoalesce.clear();
      };

      const stopActiveStream = async () => {
        const handle = activeStream;
        activeStream = undefined;
        if (handle) {
          await handle.stop().catch(() => {});
        }
      };

      const deliverMessage = (msg: InboundMessage) => {
        knownChats.set(msg.chat.platformId, msg.chat);

        // Coalesce non-mentioned group messages briefly so a paired `at` event upgrades cleanly.
        if (msg.chat.kind === "group" && !msg.mentioned && coalesceWindowMs > 0) {
          if (deduper.has(msg.platformId)) return;
          const pending = pendingCoalesce.get(msg.platformId);
          if (pending) {
            pending.msg = mergeInbound(pending.msg, msg);
            return;
          }
          const entry = { msg, timer: undefined as unknown as NodeJS.Timeout };
          entry.timer = setTimeout(() => {
            pendingCoalesce.delete(msg.platformId);
            if (closed) return;
            const decision = deduper.check(entry.msg.platformId, entry.msg);
            if (decision === "accept" || decision === "upgrade") {
              events.onMessage(entry.msg);
            }
          }, coalesceWindowMs);
          pendingCoalesce.set(msg.platformId, entry);
          return;
        }

        let effective = msg;
        const pending = pendingCoalesce.get(msg.platformId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingCoalesce.delete(msg.platformId);
          effective = mergeInbound(pending.msg, msg);
        }

        const decision = deduper.check(effective.platformId, effective);
        if (decision === "accept" || decision === "upgrade") {
          events.onMessage(effective);
        }
      };

      // ------------------------------------------------------------------ poll

      const pollOnce = async (gen: number) => {
        if (closed || gen !== generation || polling) return;
        polling = true;
        try {
          const discovered = await listConversations(runner, pFlags);
          for (const chat of discovered) {
            knownChats.set(chat.platformId, chat);
          }

          for (const chat of knownChats.values()) {
            if (closed || gen !== generation) return;
            const cursorMs = chatCursors.get(chat.platformId) ?? pollStartedAt;
            const windowStartMs = Math.max(0, cursorMs - POLL_OVERLAP_MS);
            const windowEndMs = now();
            const targetArgs = buildTargetArgs(chat);

            let res: unknown;
            try {
              res = await runner.execJson([
                "chat",
                "+chat-messages",
                ...targetArgs,
                "--start",
                new Date(windowStartMs).toISOString(),
                "--end",
                new Date(windowEndMs).toISOString(),
                "--order",
                "asc",
                "--page-all",
                "--format",
                "json",
                ...pFlags,
              ]);
            } catch {
              continue;
            }
            if (closed || gen !== generation) return;

            const ledger = parseMessageLedger(res);
            let maxSeenAt = cursorMs;
            for (const raw of ledger.messages) {
              const parsed = parsePolledMessage(raw, chat, selfIds, selfNames, botIds, now);
              if (!parsed) continue;
              maxSeenAt = Math.max(maxSeenAt, parsed.sentAt);
              const decision = deduper.check(parsed.platformId, parsed);
              if (decision === "accept" || decision === "upgrade") {
                events.onMessage(parsed);
              }
            }

            // Fail-closed cursor: only advance when the ledger proves completeness.
            if (ledger.complete && !ledger.hasMore) {
              chatCursors.set(chat.platformId, Math.max(cursorMs, maxSeenAt, windowEndMs));
            }
          }
        } finally {
          polling = false;
        }
      };

      const startPollLoop = (gen: number) => {
        if (closed || gen !== generation) return;
        clearTimers();
        pollStartedAt = now();
        events.onState({ kind: "connected" });

        const tick = async () => {
          if (closed || gen !== generation) return;
          await pollOnce(gen);
          if (closed || gen !== generation) return;
          pollTimer = setTimeout(() => {
            void tick();
          }, listenConfig.pollIntervalMs);
        };

        pollTimer = setTimeout(() => {
          void tick();
        }, 0);
      };

      // ---------------------------------------------------------------- stream

      const startStreamLoop = (gen: number, preReadyRetriesUsed = 0, postReadyDisconnects = 0) => {
        if (closed || gen !== generation) return;
        clearTimers();

        const args = ["event", "consume", ...DWS_STREAM_EVENTS, "--flatten", "--format", "ndjson", ...pFlags];

        let handle: DwsStreamHandle;
        try {
          handle = runner.spawnStream(args);
        } catch (error) {
          handlePreReadyFailure(gen, preReadyRetriesUsed, error instanceof Error ? error.message : String(error));
          return;
        }

        activeStream = handle;
        let ready = false;
        let settled = false;
        let stderrBuf = "";
        let stdoutBuf = "";
        const preReadyStderr: string[] = [];
        const preReadyStdout: string[] = [];
        const queuedStdoutLines: string[] = [];

        const processStdoutLine = (line: string) => {
          if (closed || gen !== generation) return;
          const msg = parseDwsEventLine(line, selfIds, selfNames, { botIds, now });
          if (msg) deliverMessage(msg);
        };

        const markReady = () => {
          if (ready || settled || closed || gen !== generation) return;
          ready = true;
          if (readyTimer) {
            clearTimeout(readyTimer);
            readyTimer = undefined;
          }
          events.onState({ kind: "connected" });
          while (queuedStdoutLines.length > 0) {
            const line = queuedStdoutLines.shift();
            if (line !== undefined) processStdoutLine(line);
          }
          scheduleHealthCheck(0);
        };

        const scheduleHealthCheck = (strikes: number) => {
          if (streamHealthIntervalMs <= 0 || settled || closed || gen !== generation) return;
          if (healthTimer) clearTimeout(healthTimer);
          const delay = strikes > 0 ? streamHealthRetryWaitMs : streamHealthIntervalMs;
          healthTimer = setTimeout(() => {
            healthTimer = undefined;
            void runHealthCheck(strikes);
          }, delay);
          healthTimer.unref?.();
        };

        const runHealthCheck = async (strikes: number) => {
          if (!ready || settled || closed || gen !== generation || activeStream !== handle) return;
          const targetPids = new Set<number>();
          if (typeof handle.pid === "number" && handle.pid > 0) {
            targetPids.add(handle.pid);
            const children = (await runner.listChildPids?.(handle.pid).catch(() => [])) ?? [];
            for (const c of children) targetPids.add(c);
          }
          let healthy = false;
          try {
            const statusPayload = await runner.execJson(["event", "status", "--format", "json", ...pFlags], {
              timeoutMs: 15_000,
            });
            healthy = evaluateDwsStreamStatus(statusPayload, targetPids).ok;
          } catch {
            healthy = false;
          }
          if (settled || closed || gen !== generation || activeStream !== handle) return;
          if (healthy) {
            scheduleHealthCheck(0);
            return;
          }
          const nextStrikes = strikes + 1;
          if (nextStrikes < 2) {
            scheduleHealthCheck(nextStrikes);
            return;
          }
          // Confirmed wedged stream on two consecutive checks: stop gracefully, then force settle() so
          // a hung process that ignores SIGTERM still triggers a fresh reconnect.
          void handle
            .stop()
            .catch(() => {})
            .finally(() => settle("stream health check failed"));
        };

        const onStderrChunk = (chunk: Buffer | string) => {
          if (settled || closed || gen !== generation) return;
          stderrBuf += String(chunk);
          let nl = stderrBuf.indexOf("\n");
          while (nl !== -1) {
            const line = stderrBuf.slice(0, nl).replace(/\r$/, "");
            stderrBuf = stderrBuf.slice(nl + 1);
            if (!ready) preReadyStderr.push(line);
            if (READY_LINE_PATTERN.test(line)) markReady();
            nl = stderrBuf.indexOf("\n");
          }
          if (!ready && READY_LINE_PATTERN.test(stderrBuf)) {
            markReady();
          }
        };

        const onStdoutChunk = (chunk: Buffer | string) => {
          if (settled || closed || gen !== generation) return;
          stdoutBuf += String(chunk);
          let nl = stdoutBuf.indexOf("\n");
          while (nl !== -1) {
            const line = stdoutBuf.slice(0, nl).replace(/\r$/, "");
            stdoutBuf = stdoutBuf.slice(nl + 1);
            if (ready) {
              processStdoutLine(line);
            } else {
              preReadyStdout.push(line);
              queuedStdoutLines.push(line);
            }
            nl = stdoutBuf.indexOf("\n");
          }
        };

        const settle = (diagnostic: string) => {
          if (settled) return;
          settled = true;
          if (readyTimer) {
            clearTimeout(readyTimer);
            readyTimer = undefined;
          }
          if (healthTimer) {
            clearTimeout(healthTimer);
            healthTimer = undefined;
          }
          if (activeStream === handle) activeStream = undefined;
          if (closed || gen !== generation) return;

          if (!ready) {
            const fullDiag = [...preReadyStderr, stderrBuf.trim(), ...preReadyStdout, stdoutBuf.trim(), diagnostic]
              .filter(Boolean)
              .join("\n");
            handlePreReadyFailure(gen, preReadyRetriesUsed, fullDiag);
            return;
          }

          // Disconnected after `[event] ready`: reconnect with bounded backoff.
          const nextAttempt = postReadyDisconnects + 1;
          events.onState({ kind: "reconnecting", attempt: nextAttempt });
          const delay = Math.min(MAX_POST_READY_BACKOFF_MS, retryDelayMs * 2 ** (nextAttempt - 1));
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            startStreamLoop(gen, 0, nextAttempt);
          }, delay);
        };

        handle.stderr.on("data", onStderrChunk);
        handle.stdout.on("data", onStdoutChunk);
        handle.once("error", (err) => {
          settle(err.message);
        });
        handle.once("exit", (code, signal) => {
          settle(code !== null ? `exit code ${code}` : signal ? `signal ${signal}` : "stream exited");
        });

        readyTimer = setTimeout(() => {
          readyTimer = undefined;
          if (ready || settled || closed || gen !== generation) return;
          void handle
            .stop()
            .catch(() => {})
            .finally(() => settle("ready timeout"));
        }, readyTimeoutMs);
      };

      /**
       * Enforces the `0/2/1` pre-ready subscription creation retry budget:
       * - `retryable === false` (or `terminal_hold`): 0 retries -> immediate fallback to poll
       * - `retryable === true`: max 2 retries respecting `retry_after_seconds` / `next_retry_at`
       * - unknown (`retryable === undefined`): max 1 retry
       */
      const handlePreReadyFailure = (gen: number, retriesUsed: number, diagnostic: string) => {
        if (closed || gen !== generation) return;
        const payload = parseDwsErrorPayload(diagnostic);
        const maxRetries = payload.retryable === false ? 0 : payload.retryable === true ? 2 : 1;

        if (retriesUsed < maxRetries) {
          const nextAttempt = retriesUsed + 1;
          events.onState({ kind: "reconnecting", attempt: nextAttempt });
          const waitMs = computeRetryWaitMs(payload.retryAfterSeconds, payload.nextRetryAt, retryDelayMs, now);
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            startStreamLoop(gen, nextAttempt, 0);
          }, waitMs);
          return;
        }

        // Stream subscription failed permanently: fall back to poll mode when enabled, otherwise report error.
        if (fallbackToPoll) {
          listenConfig = { ...listenConfig, mode: "poll" };
          startPollLoop(gen);
        } else {
          events.onState({ kind: "error", code: "permission_missing" });
        }
      };

      const applyListenConfig = (next: DwsListenConfig) => {
        generation += 1;
        const gen = generation;
        listenConfig = next;
        clearTimers();
        void stopActiveStream().then(() => {
          if (closed || gen !== generation) return;
          if (listenConfig.mode === "poll") {
            startPollLoop(gen);
          } else {
            events.onState({ kind: "connecting" });
            startStreamLoop(gen, 0, 0);
          }
        });
      };

      // Boot the initial listen mode.
      if (listenConfig.mode === "poll") {
        startPollLoop(generation);
      } else {
        events.onState({ kind: "connecting" });
        startStreamLoop(generation, 0, 0);
      }

      return {
        bot,
        capabilities: () => CAPABILITIES,

        updateListenConfig(
          config: DwsListenConfig & {
            readonly fallbackToPoll?: boolean;
            readonly aiTag?: boolean;
            readonly preferQuoteReply?: boolean;
            readonly ownerAliases?: readonly string[];
          },
        ): void {
          if (closed) return;
          if (typeof config.fallbackToPoll === "boolean") fallbackToPoll = config.fallbackToPoll;
          if (typeof config.aiTag === "boolean") aiTagEnabled = config.aiTag;
          if (typeof config.preferQuoteReply === "boolean") preferQuoteReply = config.preferQuoteReply;
          if (Array.isArray(config.ownerAliases)) {
            selfNames.clear();
            for (const n of [...baseSelfNames, ...config.ownerAliases]) {
              if (n.trim()) selfNames.add(n.trim());
            }
          }
          const normalized = normalizeListenConfig(config);
          if (normalized.mode === listenConfig.mode && normalized.pollIntervalMs === listenConfig.pollIntervalMs) {
            return;
          }
          if (normalized.mode === "poll" && listenConfig.mode === "poll") {
            listenConfig = normalized;
            if (pollTimer) {
              clearTimeout(pollTimer);
              const gen = generation;
              pollTimer = setTimeout(() => {
                const tick = async () => {
                  if (closed || gen !== generation) return;
                  await pollOnce(gen);
                  if (closed || gen !== generation) return;
                  pollTimer = setTimeout(() => {
                    void tick();
                  }, listenConfig.pollIntervalMs);
                };
                void tick();
              }, listenConfig.pollIntervalMs);
            }
            return;
          }
          applyListenConfig(normalized);
        },

        async send(message: OutboundMessage): Promise<SendResult> {
          knownChats.set(message.chat.platformId, message.chat);
          const isGroupOrCid = message.chat.kind !== "dm" || isConversationId(message.chat.platformId);
          const targetArgs = buildTargetArgs(message.chat);
          const files = message.files ?? [];
          const hasText = message.text.trim().length > 0;
          const hasFiles = files.length > 0;
          const spots =
            message.chat.kind !== "dm" && message.mentions?.length ? mentionSpots(message.text, message.mentions) : [];
          const hasMentions = spots.length > 0;
          const degraded: Degradation[] = [];

          // Plain-text quoted reply without mentions or files uses `+messages-reply` when preferred.
          if (preferQuoteReply && message.replyTo && hasText && !hasMentions && !hasFiles && isGroupOrCid) {
            const replyKey = randomUUID();
            try {
              const replyRes = await runner.execJson([
                "chat",
                "+messages-reply",
                "--group",
                message.chat.platformId,
                "--message-id",
                message.replyTo,
                "--content",
                message.text,
                ...(aiTagEnabled ? ["--ai-tag"] : ["--ai-tag=false"]),
                "--idempotency-key",
                replyKey,
                "--yes",
                "--format",
                "json",
                ...pFlags,
              ]);
              return {
                kind: "sent",
                platformId: extractSentMessageId(replyRes) ?? `dws-${replyKey}`,
              };
            } catch {
              // Fall back to `+messages-send` when quoted reply is unsupported or fails.
              degraded.push("quote_dropped");
            }
          } else if (message.replyTo) {
            degraded.push("quote_dropped");
          }

          if (!hasText && !hasFiles) {
            return { kind: "failed", code: "unknown", retryable: false, detail: "empty message" };
          }

          let textPlatformId = "";
          let lastPlatformId = "";

          try {
            if (hasText) {
              const idempotencyKey = randomUUID();
              const atIds = hasMentions ? [...new Set(spots.map((s) => s.mention.id))] : [];
              const body = hasMentions
                ? renderMentions(message.text, message.mentions, (m) => `<@${m.id}>`)
                : message.text;
              const args = [
                "chat",
                "+messages-send",
                "--as",
                "user",
                ...targetArgs,
                "--markdown",
                body,
                ...(atIds.length > 0 ? ["--at-open-dingtalk-ids", atIds.join(",")] : []),
                ...(aiTagEnabled ? ["--ai-tag"] : ["--ai-tag=false"]),
                "--idempotency-key",
                idempotencyKey,
                "--yes",
                "--format",
                "json",
                ...pFlags,
              ];
              const res = await runner.execJson(args);
              textPlatformId = extractSentMessageId(res) ?? `dws-${idempotencyKey}`;
              lastPlatformId = textPlatformId;
            }

            for (const file of files) {
              const idempotencyKey = randomUUID();
              const abs = isAbsolute(file.path);
              const fileArg = abs ? basename(file.path) : file.path;
              const execOpts = abs ? { cwd: dirname(file.path), timeoutMs: 120_000 } : { timeoutMs: 120_000 };
              const args = [
                "chat",
                "+messages-send",
                "--as",
                "user",
                ...targetArgs,
                "--file",
                fileArg,
                ...(aiTagEnabled ? ["--ai-tag"] : ["--ai-tag=false"]),
                "--idempotency-key",
                idempotencyKey,
                "--yes",
                "--format",
                "json",
                ...pFlags,
              ];
              const res = await runner.execJson(args, execOpts);
              lastPlatformId = extractSentMessageId(res) ?? `dws-${idempotencyKey}`;
            }

            return {
              kind: "sent",
              platformId: textPlatformId || lastPlatformId,
              ...(degraded.length > 0 ? { degraded } : {}),
            };
          } catch (error) {
            return withTextSent(mapSendError(error), textPlatformId);
          }
        },

        async react() {},
        async setTyping() {},

        async download(attachment: InboundAttachment, toPath: string): Promise<void> {
          const handle = decodeAttachmentHandle(attachment.id);
          if (!handle) {
            throw new Error(`Invalid DingTalk attachment handle: ${attachment.id}`);
          }
          await runner.execJson(
            [
              "chat",
              "message",
              "download-media",
              "--type",
              "mediaId",
              "--resource-id",
              handle.resourceId,
              "--message-id",
              handle.messageId,
              "--open-conversation-id",
              handle.conversationId,
              "--output",
              toPath,
              "--format",
              "json",
              ...pFlags,
            ],
            { timeoutMs: 120_000 },
          );
        },

        async listMembers(chat: ChatRef): Promise<readonly Sender[]> {
          const res = await runner.execJson([
            "chat",
            "+chat-members-list",
            "--group",
            chat.platformId,
            "--format",
            "json",
            ...pFlags,
          ]);
          const members = parseMemberListResponse(res);
          for (const member of members) {
            if (member.isBot) botIds.add(member.id);
          }
          return members;
        },

        async close(): Promise<void> {
          closed = true;
          generation += 1;
          clearTimers();
          clearCoalesce();
          await stopActiveStream();
        },
      };
    },
  };
}

// ------------------------------------------------------------------- helpers

interface AuthInfo {
  readonly authenticated: boolean;
  readonly userId: string | undefined;
  readonly userName: string | undefined;
  readonly corpId: string | undefined;
  readonly corpName: string | undefined;
  readonly openDingTalkId: string | undefined;
}

async function readAuthStatus(runner: DwsRunner, profileFlags: readonly string[]): Promise<AuthInfo | undefined> {
  try {
    const res = await runner.execJson(["auth", "status", "--format", "json", ...profileFlags]);
    return parseAuthStatus(res);
  } catch {
    return undefined;
  }
}

function parseAuthStatus(raw: unknown): AuthInfo {
  if (!isRecord(raw)) {
    return {
      authenticated: false,
      userId: undefined,
      userName: undefined,
      corpId: undefined,
      corpName: undefined,
      openDingTalkId: undefined,
    };
  }
  const source = isRecord(raw.current)
    ? raw.current
    : isRecord(raw.profile)
      ? raw.profile
      : isRecord(raw.user)
        ? { ...raw, ...raw.user }
        : raw;

  const userId = asNonEmptyString(source.user_id ?? source.userId ?? source.staff_id ?? source.staffId);
  const userName = asNonEmptyString(source.user_name ?? source.userName ?? source.name ?? source.nick);
  const corpId = asNonEmptyString(source.corp_id ?? source.corpId);
  const corpName = asNonEmptyString(source.corp_name ?? source.corpName);
  const openDingTalkId = asNonEmptyString(source.open_dingtalk_id ?? source.openDingTalkId ?? source.openDingtalkId);

  const explicitAuth =
    typeof raw.authenticated === "boolean"
      ? raw.authenticated
      : typeof source.authenticated === "boolean"
        ? source.authenticated
        : typeof raw.logged_in === "boolean"
          ? raw.logged_in
          : typeof raw.loggedIn === "boolean"
            ? raw.loggedIn
            : undefined;
  const statusStr = asNonEmptyString(raw.status ?? source.status)?.toLowerCase();
  const authenticated =
    explicitAuth !== undefined
      ? explicitAuth
      : statusStr !== undefined
        ? statusStr === "authenticated" || statusStr === "ok" || statusStr === "logged_in" || statusStr === "active"
        : Boolean(userId || openDingTalkId);

  return { authenticated, userId, userName, corpId, corpName, openDingTalkId };
}

async function readSelfContact(
  runner: DwsRunner,
  profileFlags: readonly string[],
): Promise<{ readonly userId?: string; readonly userName?: string; readonly openDingTalkId?: string } | undefined> {
  try {
    const res = await runner.execJson(["contact", "user", "get-self", "--format", "json", ...profileFlags]);
    if (!isRecord(res)) return undefined;
    // Real `dws contact user get-self` returns `{ success: true, result: [{ orgEmployeeModel: {...} }] }`.
    const firstResult = Array.isArray(res.result)
      ? res.result.find((item) => isRecord(item))
      : isRecord(res.result)
        ? res.result
        : undefined;
    const container = isRecord(firstResult) ? firstResult : res;
    const emp = isRecord(container.orgEmployeeModel) ? container.orgEmployeeModel : container;
    const userId = asNonEmptyString(
      emp.userId ?? emp.user_id ?? container.userId ?? container.user_id ?? res.userId ?? res.user_id,
    );
    const userName = asNonEmptyString(
      emp.orgUserName ?? emp.name ?? container.name ?? container.userName ?? res.name ?? res.userName,
    );
    const openDingTalkId = asNonEmptyString(
      emp.openDingTalkId ??
        emp.open_dingtalk_id ??
        emp.openDingtalkId ??
        container.openDingTalkId ??
        container.open_dingtalk_id ??
        container.openDingtalkId ??
        res.openDingTalkId ??
        res.open_dingtalk_id ??
        res.openDingtalkId,
    );
    return {
      ...(userId ? { userId } : {}),
      ...(userName ? { userName } : {}),
      ...(openDingTalkId ? { openDingTalkId } : {}),
    };
  } catch {
    return undefined;
  }
}

async function listConversations(runner: DwsRunner, profileFlags: readonly string[]): Promise<ChatRef[]> {
  try {
    const res = await runner.execJson([
      "chat",
      "+conversation-list",
      "--limit",
      "50",
      "--format",
      "json",
      ...profileFlags,
    ]);
    const list = Array.isArray(res)
      ? res
      : isRecord(res)
        ? ((Array.isArray(res.conversations)
            ? res.conversations
            : Array.isArray(res.items)
              ? res.items
              : Array.isArray(res.chats)
                ? res.chats
                : []) as unknown[])
        : [];
    const out: ChatRef[] = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = asNonEmptyString(item.openConversationId ?? item.conversationId ?? item.chatId ?? item.id);
      if (!id) continue;
      const typeRaw = String(item.conversationType ?? item.type ?? "").toLowerCase();
      const kind = typeRaw === "1" || typeRaw === "dm" || typeRaw === "direct" || typeRaw === "o2o" ? "dm" : "group";
      const name = asNonEmptyString(item.title ?? item.name ?? item.conversationTitle);
      out.push({ platformId: id, kind, ...(name ? { name } : {}) });
    }
    return out;
  } catch {
    return [];
  }
}

function parseMessageLedger(raw: unknown): {
  readonly messages: readonly unknown[];
  readonly complete: boolean;
  readonly hasMore: boolean;
} {
  if (!isRecord(raw)) {
    return { messages: [], complete: false, hasMore: true };
  }
  const messages = Array.isArray(raw.messages) ? raw.messages : Array.isArray(raw.items) ? raw.items : [];
  const complete = raw.complete === true;
  const hasMore = raw.hasMore === true;
  return { messages, complete, hasMore };
}

/**
 * Parses `dws chat +chat-members-list --format json` strictly fail-closed:
 * throws on incomplete pagination, `hasMore === true`, or reported failures so callers
 * never mistake a partial member list for a complete safety check.
 */
function parseMemberListResponse(raw: unknown): Sender[] {
  if (!isRecord(raw)) {
    throw new Error("Invalid member list response from dws");
  }
  if (raw.complete === false || raw.hasMore === true) {
    throw new Error("Incomplete group member list from dws");
  }
  if (Array.isArray(raw.failures) && raw.failures.length > 0) {
    throw new Error("Group member list returned failures from dws");
  }

  const buckets = isRecord(raw.buckets) ? raw.buckets : undefined;
  const userBucket = buckets && isRecord(buckets.users) ? buckets.users : undefined;
  const botBucket = buckets && isRecord(buckets.bots) ? buckets.bots : undefined;

  for (const bucket of [userBucket, botBucket]) {
    if (!bucket) continue;
    if (bucket.complete === false || bucket.hasMore === true) {
      throw new Error("Incomplete member bucket from dws");
    }
    if (Array.isArray(bucket.failures) && bucket.failures.length > 0) {
      throw new Error("Member bucket returned failures from dws");
    }
  }

  const rawUsers = extractBucketList(userBucket) ?? (Array.isArray(raw.users) ? raw.users : undefined);
  const rawBots = extractBucketList(botBucket) ?? (Array.isArray(raw.bots) ? raw.bots : undefined);

  if (rawUsers === undefined && rawBots === undefined) {
    throw new Error("Member list response missing users/bots buckets");
  }
  // Require top-level complete or complete user bucket (a complete bot bucket alone cannot verify human members).
  if (raw.complete !== true && userBucket?.complete !== true) {
    throw new Error("Group member list completeness unverified");
  }

  const seen = new Map<string, Sender>();

  for (const item of rawUsers ?? []) {
    const sender = toMemberSender(item, false);
    if (sender) seen.set(sender.id, sender);
  }
  for (const item of rawBots ?? []) {
    const sender = toMemberSender(item, true);
    if (sender) seen.set(sender.id, sender);
  }

  return [...seen.values()];
}

function extractBucketList(bucket: Record<string, unknown> | undefined): readonly unknown[] | undefined {
  if (!bucket) return undefined;
  if (Array.isArray(bucket.items)) return bucket.items;
  if (Array.isArray(bucket.members)) return bucket.members;
  if (Array.isArray(bucket.users)) return bucket.users;
  if (Array.isArray(bucket.bots)) return bucket.bots;
  return undefined;
}

function toMemberSender(raw: unknown, isBot: boolean): Sender | undefined {
  if (!isRecord(raw)) return undefined;
  const id = asNonEmptyString(
    raw.openDingTalkId ??
      raw.open_dingtalk_id ??
      raw.openBotId ??
      raw.open_bot_id ??
      raw.userId ??
      raw.user_id ??
      raw.id,
  );
  if (!id) return undefined;
  const name =
    asNonEmptyString(raw.nick ?? raw.name ?? raw.userName ?? raw.displayName ?? raw.botName ?? raw.title) ?? id;
  return { id, name, isBot };
}

function mergeInbound(first: InboundMessage, second: InboundMessage): InboundMessage {
  const mentioned = Boolean(first.mentioned || second.mentioned);
  const addressedToBot = Boolean(first.addressedToBot || second.addressedToBot || mentioned);
  const replyTo = second.replyTo ?? first.replyTo;
  const text = second.text.length >= first.text.length ? second.text : first.text;
  return {
    ...first,
    ...second,
    text,
    ...(replyTo ? { replyTo } : {}),
    addressedToBot,
    mentioned,
  };
}

function normalizeListenConfig(override?: Partial<DwsListenConfig>, credentials?: Credentials): DwsListenConfig {
  const rawMode = override?.mode ?? credentials?.listenMode;
  const mode: DwsListenMode = rawMode === "poll" ? "poll" : "stream";
  const rawInterval =
    override?.pollIntervalMs ??
    (credentials?.pollIntervalMs ? Number(credentials.pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS);
  const pollIntervalMs =
    Number.isFinite(rawInterval) && rawInterval > 0 ? Math.max(10, Math.trunc(rawInterval)) : DEFAULT_POLL_INTERVAL_MS;
  return { mode, pollIntervalMs };
}

function computeRetryWaitMs(
  retryAfterSeconds: number | undefined,
  nextRetryAt: string | undefined,
  defaultDelayMs: number,
  now: () => number,
): number {
  if (retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    return Math.round(retryAfterSeconds * 1000);
  }
  if (nextRetryAt) {
    const target = Date.parse(nextRetryAt);
    if (Number.isFinite(target)) {
      return Math.max(0, target - now());
    }
  }
  return defaultDelayMs;
}

function isConversationId(id: string): boolean {
  return id.startsWith("cid");
}

function buildTargetArgs(chat: ChatRef): string[] {
  if (chat.kind !== "dm" || isConversationId(chat.platformId)) {
    return ["--group", chat.platformId];
  }
  return ["--open-dingtalk-id", chat.platformId];
}

function extractSentMessageId(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  return asNonEmptyString(
    raw.messageId ?? raw.openMessageId ?? raw.message_id ?? raw.openTaskId ?? raw.taskId ?? raw.id,
  );
}

function mapSendError(error: unknown): SendResult {
  if (error instanceof DwsCliError) {
    if (error.timedOut) return { kind: "uncertain" };
    const text = `${error.reason ?? ""} ${error.category ?? ""} ${error.message}`.toLowerCase();
    const detail = error.reason ?? error.message;
    if (text.includes("rate") || text.includes("429") || text.includes("qps") || text.includes("throttl")) {
      return { kind: "failed", code: "rate_limited", retryable: true, detail };
    }
    if (text.includes("forbidden") || text.includes("403") || text.includes("permission") || text.includes("unauth")) {
      return { kind: "failed", code: "forbidden", retryable: false, detail };
    }
    if (text.includes("too large") || text.includes("size") || text.includes("exceed")) {
      return { kind: "failed", code: "too_large", retryable: false, detail };
    }
    if (
      text.includes("not found") ||
      text.includes("dismissed") ||
      text.includes("dissolved") ||
      text.includes("chat_gone")
    ) {
      return { kind: "failed", code: "chat_gone", retryable: false, detail };
    }
    if (text.includes("network") || text.includes("econn") || text.includes("enotfound") || text.includes("timeout")) {
      return { kind: "failed", code: "network", retryable: true, detail };
    }
    return {
      kind: "failed",
      code: "unknown",
      retryable: error.retryable ?? false,
      detail,
    };
  }
  return {
    kind: "failed",
    code: "unknown",
    retryable: false,
    detail: error instanceof Error ? error.message : String(error),
  };
}

function classifyInstallError(error: unknown): MingleError {
  if (error instanceof MingleError) return error;
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (
    text.includes("could not resolve") ||
    text.includes("econn") ||
    text.includes("enotfound") ||
    text.includes("etimedout") ||
    text.includes("network") ||
    text.includes("fetch failed") ||
    text.includes("timed out")
  ) {
    return new MingleError("dws_install_network", "could not download dws; check network or proxy settings");
  }
  if (text.includes("eacces") || text.includes("eperm") || text.includes("permission denied")) {
    return new MingleError("dws_install_permission", "permission denied while installing dws");
  }
  return new MingleError("dws_install_failed", "automatic dws installation failed; install dws manually in a terminal");
}

function classifyLoginError(error: unknown): MingleError {
  if (error instanceof MingleError) return error;
  if (error instanceof DwsCliError && error.timedOut) {
    return new MingleError("dws_login_timeout", "DingTalk sign-in timed out; try again");
  }
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (text.includes("timed out") || text.includes("timeout")) {
    return new MingleError("dws_login_timeout", "DingTalk sign-in timed out; try again");
  }
  if (text.includes("not found") && text.includes("dws")) {
    return new MingleError("dws_not_found", "install dws first before signing in");
  }
  return new MingleError("dws_login_failed", "DingTalk sign-in did not complete; try again");
}

function mapOnboardingError(error: unknown): "network" | "denied" | "not_signed_in" | "unknown" {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (msg.includes("network") || msg.includes("econn") || msg.includes("enotfound")) return "network";
  if (msg.includes("denied") || msg.includes("reject")) return "denied";
  if (msg.includes("not logged") || msg.includes("unauth")) return "not_signed_in";
  return "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

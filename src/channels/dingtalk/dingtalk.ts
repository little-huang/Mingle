import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import { DWClient, TOPIC_ROBOT } from "dingtalk-stream";
import type {
  Capabilities,
  Channel,
  ChannelConnection,
  ChannelEvents,
  ChatRef,
  Credentials,
  Degradation,
  InboundAttachment,
  InboundMessage,
  LiveOptions,
  LiveReply,
  OnboardingEvent,
  OutboundMessage,
  ReactionState,
  SendResult,
} from "../channel.ts";
import { type Mention, mentionSpots, renderMentions } from "../mention.ts";

/**
 * DingTalk (钉钉): app created by scanning (device registration), messages over the
 * Stream connection (no public address), replies through the robot OpenAPI, and an
 * AI card for the live progress view.
 *
 * Endpoints, the shared AI card template and the text-reaction parameters follow
 * dsh-im's implementation, src/channels/dingtalk/, https://github.com/xmanrui/dsh-im
 * (MIT, Copyright (c) xmanrui).
 */

const REGISTRATION_BASE = "https://oapi.dingtalk.com";
const API_BASE = "https://api.dingtalk.com";
/** Device-registration source identifier, as in dsh-im's device-auth.mjs. */
const REGISTRATION_SOURCE = "DING_DWS_CLAW";
/** DingTalk's shared AI card template (streaming markdown in msgContent). */
const AI_CARD_TEMPLATE = "02fcf2f4-5e02-4a85-b672-46d1f715543e.schema";
const THINKING = "🤔思考中";
const TEXT_REACTION_ID = "2659900";
const TEXT_REACTION_BACKGROUND = "im_bg_1";
const QR_MAX_MS = 15 * 60_000;
/** DingTalk's media upload takes images and files up to 20 MB. */
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
/** What the robot's image message (sampleImageMsg) shows inline; everything else goes as a file. */
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".bmp"]);
/** The app is started from Finder, so Homebrew's bin directories are not on its PATH. */
const FFMPEG_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
const DWS_DIRS = [join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

function findDwsBin(): string | undefined {
  for (const dir of DWS_DIRS) {
    const candidate = join(dir, "dws");
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Not present or not executable in this directory.
    }
  }
  return undefined;
}

export interface DingtalkQuoteReply {
  readonly robotCode: string;
  readonly conversationId: string;
  readonly replyTo: string;
  readonly text: string;
  readonly atUserIds: readonly string[];
  readonly staffId?: string;
  readonly refSender?: string;
}

export type DingtalkQuoteReplyFn = (input: DingtalkQuoteReply) => Promise<string | undefined>;

const BOLD_WRAP_PAIRS: Readonly<Record<string, string>> = {
  "「": "」",
  "『": "』",
  "（": "）",
  "“": "”",
  "‘": "’",
  "【": "】",
  "《": "》",
  "(": ")",
  '"': '"',
  "'": "'",
  "[": "]",
};
const IS_PUNCT_OR_SYM = /[\p{P}\p{S}]/u;
const IS_WORD_CHAR = /[^\s\p{P}\p{S}]/u;

/**
 * Fix CommonMark flanking-delimiter breaks when `**` touches CJK/ASCII punctuation next to word chars
 * (e.g. `的**「管理后台」**里` -> `的「**管理后台**」里`, `的**「A」和「B」**里` -> `的 **「A」和「B」** 里`),
 * skipping fenced and inline code spans.
 */
export function fixDingtalkMarkdown(text: string): string {
  if (!text || !text.includes("**")) return text;
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i];
    if (!seg || !seg.includes("**")) continue;
    parts[i] = seg.replace(/\*\*([^*\n]+?)\*\*/g, (match, inner: string, offset: number, full: string) => {
      if (!inner.trim() || /^\s|\s$/.test(inner)) return match;
      const prev = offset > 0 ? (full[offset - 1] ?? "") : "";
      const next = offset + match.length < full.length ? (full[offset + match.length] ?? "") : "";
      const first = inner[0] ?? "";
      const last = inner[inner.length - 1] ?? "";
      // Case 1: whole bold span is wrapped in one matching quote/bracket pair -> move quotes outside `**`.
      const closer = BOLD_WRAP_PAIRS[first];
      if (closer && last === closer && inner.length >= 3) {
        const core = inner.slice(1, -1);
        if (!core.includes(closer) && !/^\s|\s$/.test(core)) {
          const coreFirst = core[0] ?? "";
          const coreLast = core[core.length - 1] ?? "";
          const padL = IS_PUNCT_OR_SYM.test(coreFirst) ? " " : "";
          const padR = IS_PUNCT_OR_SYM.test(coreLast) ? " " : "";
          return `${first}${padL}**${core}**${padR}${closer}`;
        }
      }
      // Case 2: single-side or nested punctuation touching `**` with a word/CJK char outside -> pad outer space.
      const needL = IS_PUNCT_OR_SYM.test(first) && IS_WORD_CHAR.test(prev);
      const needR = IS_PUNCT_OR_SYM.test(last) && IS_WORD_CHAR.test(next);
      if (!needL && !needR) return match;
      return `${needL ? " " : ""}${match}${needR ? " " : ""}`;
    });
  }
  return parts.join("");
}

/**
 * Native DingTalk group quote-reply via `dws chat message send-by-bot --reply --ref-sender`.
 * Resolves `senderOpenDingTalkId` via `dws chat message list-by-ids` once per colleague and caches
 * `staffId -> openDingTalkId` in memory; returns `undefined` on any failure so callers fall back
 * seamlessly to `sendMentioning` / `sendMarkdown`.
 */
function createDwsQuoteReply(): DingtalkQuoteReplyFn {
  const run = promisify(execFile);
  const staffToOpenId = new Map<string, string>();
  return async (input) => {
    const dws = findDwsBin();
    if (!dws) return undefined;
    const env = {
      ...process.env,
      PATH: `${DWS_DIRS.join(":")}:${process.env.PATH ?? ""}`,
      // Keep dws-at-guard's CEO noSend check active; disable only plain-@ check so code tokens
      // like `@override` inside markdown replies are not falsely blocked.
      DWS_AT_GUARD: "off",
    };
    let refSender = input.refSender || (input.staffId ? staffToOpenId.get(input.staffId) : undefined);
    if (!refSender) {
      try {
        const { stdout } = await run(
          dws,
          ["chat", "message", "list-by-ids", "--msg-ids", input.replyTo, "--format", "json"],
          { env, timeout: 10_000 },
        );
        const parsed = JSON.parse(stdout) as {
          result?: { messages?: { senderOpenDingTalkId?: string }[] };
          messages?: { senderOpenDingTalkId?: string }[];
        };
        const msg = parsed.result?.messages?.[0] ?? parsed.messages?.[0];
        if (msg?.senderOpenDingTalkId) {
          refSender = msg.senderOpenDingTalkId;
          if (input.staffId) {
            staffToOpenId.set(input.staffId, refSender);
            if (staffToOpenId.size > 500) staffToOpenId.delete(staffToOpenId.keys().next().value as string);
          }
        }
      } catch {
        return undefined;
      }
    }
    if (!refSender) return undefined;
    const args = [
      "chat",
      "message",
      "send-by-bot",
      "--robot-code",
      input.robotCode,
      "--conversation-id",
      input.conversationId,
      "--reply",
      input.replyTo,
      "--ref-sender",
      refSender,
    ];
    if (input.atUserIds.length > 0) {
      args.push("--at-user-ids", input.atUserIds.join(","));
    }
    args.push("--text", input.text, "--format", "json", "--yes");
    try {
      const { stdout } = await run(dws, args, { env, timeout: 15_000 });
      const parsed = JSON.parse(stdout) as { success?: boolean; result?: { processQueryKey?: string } };
      if (!parsed.success) return undefined;
      return parsed.result?.processQueryKey || `out-${randomUUID()}`;
    } catch {
      return undefined;
    }
  };
}

/**
 * An mp4's length in whole seconds and its first frame as a JPEG: a video message needs both.
 * Undefined when ffmpeg is not installed or cannot read the file; the caller then sends a file.
 */
async function videoPoster(path: string): Promise<{ seconds: string; poster: Buffer } | undefined> {
  const run = promisify(execFile);
  for (const dir of FFMPEG_DIRS) {
    const out = join(tmpdir(), `mingle-poster-${randomUUID()}.jpg`);
    try {
      const { stdout } = await run(
        join(dir, "ffprobe"),
        ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
        { timeout: 20_000 },
      );
      await run(join(dir, "ffmpeg"), ["-y", "-v", "error", "-i", path, "-vframes", "1", "-q:v", "3", out], {
        timeout: 30_000,
      });
      return { seconds: String(Math.max(1, Math.round(Number(stdout.trim()) || 1))), poster: await readFile(out) };
    } catch {
      // Not installed in this directory, or the file is not a readable video: try the next one.
    } finally {
      await rm(out, { force: true });
    }
  }
  return undefined;
}

const CAPABILITIES: Capabilities = {
  quoteReply: true,
  reactions: true,
  typingIndicator: false,
  fileUpload: true,
  fileDownload: true,
  listMembers: false,
  // In groups, through the reply address of a recent message there (see sendBySession).
  mentions: true,
  maxTextLength: 5000,
};

type Fetch = typeof fetch;

export interface DingtalkMessage {
  msgId: string;
  conversationId: string;
  conversationType: string; // "1" direct, "2" group
  conversationTitle?: string;
  senderStaffId?: string;
  senderId?: string;
  senderNick?: string;
  isInAtList?: boolean;
  createAt?: number;
  robotCode?: string;
  /** Where to reply to this message; unlike the robot send API it takes `at`. */
  sessionWebhook?: string;
  /** When `sessionWebhook` stops working, epoch milliseconds. */
  sessionWebhookExpiredTime?: number;
  msgtype: string;
  text?: { content?: string };
  content?: {
    downloadCode?: string;
    fileName?: string;
    recognition?: string;
    richText?: { text?: string; downloadCode?: string; type?: string }[];
  };
}

/** The Stream client surface used here. Injected so tests run offline. */
export interface StreamClientLike {
  registerCallbackListener(
    topic: string,
    callback: (event: { headers: { messageId: string }; data: string }) => void,
  ): unknown;
  socketCallBackResponse(messageId: string, result: unknown): void;
  connect(): Promise<void>;
  disconnect(): void;
  /** False while the socket is down (dingtalk-stream's `DWClient.connected`). */
  connected?: boolean;
  /** dingtalk-stream's runtime config (autoReconnect defaults true and races with our controller). */
  config?: { autoReconnect?: boolean };
  /** dingtalk-stream's keep-alive timer, left running when its socket closes. */
  heartbeatIntervallId?: ReturnType<typeof setInterval> | undefined;
  /** dingtalk-stream's current socket, and the private step that opens a new one in its place. */
  socket?: {
    readyState?: number;
    removeAllListeners(): unknown;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    close?: (code?: number, reason?: string) => void;
    terminate(): void;
  };
  _connect?: () => Promise<void>;
}

export function dingtalkApi(fetchImpl: Fetch = fetch) {
  const tokens = new Map<string, { token: string; until: number }>();

  async function json<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
    const body = (await response.json().catch(() => ({}))) as T & { errcode?: number; code?: string; message?: string };
    if (!response.ok || (body.errcode !== undefined && body.errcode !== 0)) {
      throw Object.assign(new Error(`DingTalk ${response.status} ${body.code ?? body.errcode ?? ""}`), {
        status: response.status,
      });
    }
    return body;
  }

  async function token(appKey: string, appSecret: string): Promise<string> {
    const cached = tokens.get(appKey);
    if (cached && cached.until > Date.now()) return cached.token;
    const body = await json<{ accessToken?: string; expireIn?: number }>(`${API_BASE}/v1.0/oauth2/accessToken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey, appSecret }),
    });
    if (!body.accessToken) throw new Error("DingTalk returned no access token");
    tokens.set(appKey, {
      token: body.accessToken,
      until: Date.now() + Math.max(60, (body.expireIn ?? 7200) - 60) * 1000,
    });
    return body.accessToken;
  }

  const call = async <T>(c: { appKey: string; appSecret: string }, path: string, body: unknown, method = "POST") =>
    json<T>(`${API_BASE}/${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-acs-dingtalk-access-token": await token(c.appKey, c.appSecret),
      },
      body: JSON.stringify(body),
    });

  /** Upload to the media store; the returned media ID is what image and file messages carry. */
  async function uploadMedia(
    c: { appKey: string; appSecret: string },
    file: { bytes: Buffer; name: string },
    type: "image" | "file" | "video",
  ): Promise<string> {
    const url = new URL(`${REGISTRATION_BASE}/media/upload`);
    url.searchParams.set("access_token", await token(c.appKey, c.appSecret));
    url.searchParams.set("type", type);
    const form = new FormData();
    form.append("media", new Blob([new Uint8Array(file.bytes)]), file.name);
    const body = await json<{ media_id?: string }>(url.toString(), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    if (!body.media_id) throw new Error("DingTalk returned no media ID");
    return body.media_id;
  }

  /**
   * Post to a message's reply address (`sessionWebhook`). Only DingTalk's own HTTPS hosts are
   * accepted: the address comes from the inbound callback, and the access token goes with it.
   */
  async function sendBySession(c: { appKey: string; appSecret: string }, address: string, body: unknown) {
    const url = trustedSessionWebhook(address);
    if (!url) throw new Error("DingTalk reply address is not on dingtalk.com");
    await json(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-acs-dingtalk-access-token": await token(c.appKey, c.appSecret),
      },
      body: JSON.stringify(body),
    });
  }

  return {
    token,
    call,
    uploadMedia,
    sendBySession,
    register: {
      async begin(signal?: AbortSignal) {
        const post = <T>(path: string, body: unknown) =>
          json<T>(`${REGISTRATION_BASE}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            ...(signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) } : {}),
          });
        const init = await post<{ nonce?: string }>("/app/registration/init", { source: REGISTRATION_SOURCE });
        if (!init.nonce) throw new Error("DingTalk returned no nonce");
        const begun = await post<{
          device_code?: string;
          verification_uri_complete?: string;
          expires_in?: number;
          interval?: number;
        }>("/app/registration/begin", { nonce: init.nonce });
        if (!begun.device_code || !begun.verification_uri_complete) throw new Error("DingTalk returned no QR");
        const url = new URL(begun.verification_uri_complete);
        if (url.protocol !== "https:" || !(url.hostname === "dingtalk.com" || url.hostname.endsWith(".dingtalk.com"))) {
          throw new Error("DingTalk returned a QR outside dingtalk.com");
        }
        return {
          deviceCode: begun.device_code,
          url: url.toString(),
          expiresInMs: Math.min((begun.expires_in ?? 600) * 1000, QR_MAX_MS),
          intervalMs: Math.max(1, begun.interval ?? 5) * 1000,
        };
      },
      poll(deviceCode: string, signal?: AbortSignal) {
        return json<{ status?: string; client_id?: string; client_secret?: string }>(
          `${REGISTRATION_BASE}/app/registration/poll`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ device_code: deviceCode }),
            ...(signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) } : {}),
          },
        );
      },
    },
  };
}

export type DingtalkApi = ReturnType<typeof dingtalkApi>;

export interface DingtalkOptions {
  readonly api?: DingtalkApi;
  readonly createClient?: (credentials: { clientId: string; clientSecret: string }) => StreamClientLike;
  readonly quoteReply?: DingtalkQuoteReplyFn;
}

export function dingtalkChannel(options: DingtalkOptions = {}): Channel {
  const api = options.api ?? dingtalkApi();
  // Use dws native group quote-reply in live mode; stay strictly offline when tests mock `api`.
  const quoteReply = options.quoteReply ?? (options.api ? undefined : createDwsQuoteReply());
  const create =
    options.createClient ??
    ((c) =>
      new DWClient({
        clientId: c.clientId,
        clientSecret: c.clientSecret,
        keepAlive: true,
      }) as unknown as StreamClientLike);

  return {
    platform: "dingtalk",
    // Only people in the organization can message the bot or add it to a group.
    trust: "org",
    onboarding: { kind: "qr", desktopLink: true },
    manualSetupUrl: "https://open-dev.dingtalk.com/",
    manualFields: [
      { key: "clientId", labelKey: "dingtalk.clientId", secret: false },
      { key: "clientSecret", labelKey: "dingtalk.clientSecret", secret: true },
    ],

    async *onboard(input, signal, context): AsyncIterable<OnboardingEvent> {
      const name = context?.agentName ?? "DingTalk bot";
      if (input?.clientId && input.clientSecret) {
        try {
          await api.token(input.clientId, input.clientSecret);
          yield {
            kind: "succeeded",
            credentials: { clientId: input.clientId, clientSecret: input.clientSecret, name },
            bot: { id: input.clientId, name },
          };
        } catch {
          yield { kind: "failed", code: "invalid_credentials" };
        }
        return;
      }

      let attempt: Awaited<ReturnType<DingtalkApi["register"]["begin"]>>;
      try {
        attempt = await api.register.begin(signal);
      } catch {
        yield { kind: "failed", code: signal.aborted ? "cancelled" : "network" };
        return;
      }
      const deadline = Date.now() + attempt.expiresInMs;
      yield { kind: "qr_ready", qrContent: attempt.url, expiresAt: deadline };
      while (!signal.aborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, attempt.intervalMs));
        if (signal.aborted) break;
        let state: { status?: string; client_id?: string; client_secret?: string };
        try {
          state = await api.register.poll(attempt.deviceCode, signal);
        } catch {
          continue;
        }
        const status = String(state.status ?? "").toUpperCase();
        if (status === "SUCCESS" && state.client_id && state.client_secret) {
          yield {
            kind: "succeeded",
            credentials: { clientId: state.client_id, clientSecret: state.client_secret, name },
            bot: { id: state.client_id, name },
          };
          return;
        }
        if (status === "EXPIRED") {
          yield { kind: "failed", code: "expired" };
          return;
        }
        if (status === "FAIL") {
          yield { kind: "failed", code: "denied" };
          return;
        }
      }
      yield { kind: "failed", code: signal.aborted ? "cancelled" : "expired" };
    },

    async connect(credentials: Credentials, events: ChannelEvents): Promise<ChannelConnection> {
      const keys = { appKey: credentials.clientId ?? "", appSecret: credentials.clientSecret ?? "" };
      // For apps created by registration the robot code is the client ID.
      const robotCode = credentials.robotCode ?? keys.appKey;
      await api.token(keys.appKey, keys.appSecret);
      const client = create({ clientId: keys.appKey, clientSecret: keys.appSecret });
      if (client.config) client.config.autoReconnect = false;
      // dingtalk-stream reconnects via `setTimeout(this.connect)` and drops the promise, so one
      // failed endpoint fetch (a network blip) leaves inbound dead for good while sends still
      // work (2026-11-27: TLS error at 11:18, messages @-ing the bot never arrived). Its endpoint
      // fetch also has no timeout and can hang just as silently (same day, 13:06-14:10: no socket,
      // no error). And if its built-in autoReconnect, a backoff retry timer, and the watchdog all
      // race during a blip, a late timer kills the freshly-recovered healthy socket via terminate(),
      // leaving a half-open zombie socket on DingTalk's gateway that causes 60 s ACK-timeout delays
      // (2026-12-16 11:11–11:22). So autoReconnect is disabled above and all reconnects go through
      // one single-flight controller:
      // 1. Track one `retryTimer`, cancel it on every connect/close, and skip connect() when already connected.
      // 2. Always clear `heartbeatIntervallId` on socket close/retire so dead sockets stop firing terminate().
      // 3. Gracefully send WebSocket close(1000) when retiring an OPEN socket (with a 2 s terminate fallback)
      //    so DingTalk immediately drops the old gateway route instead of waiting 60 s for ACK timeout.
      let closed = false;
      let retryMs = 1_000;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let attemptSince: number | undefined;
      const clearHeartbeat = () => {
        if (client.heartbeatIntervallId !== undefined) {
          clearInterval(client.heartbeatIntervallId);
          client.heartbeatIntervallId = undefined;
        }
      };
      const cancelRetry = () => {
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
      };
      const scheduleRetry = (delayMs: number) => {
        if (closed || client.connected === true || retryTimer !== undefined) return;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void client.connect();
        }, delayMs);
        retryTimer.unref?.();
      };
      const retireSocket = (previous: StreamClientLike["socket"]) => {
        clearHeartbeat();
        if (!previous) return;
        previous.removeAllListeners();
        previous.on("error", () => {}); // terminating a socket that is still connecting emits one
        if (previous.readyState === 1 && typeof previous.close === "function") {
          try {
            previous.close(1000, "reconnecting");
          } catch {}
          const killer = setTimeout(() => {
            try {
              previous.terminate();
            } catch {}
          }, 2_000);
          killer.unref?.();
        } else {
          previous.terminate();
        }
      };
      const openSocket = client._connect?.bind(client);
      if (openSocket) {
        client._connect = async () => {
          retireSocket(client.socket);
          await openSocket();
          const sock = client.socket;
          sock?.on?.("close", () => {
            if (client.socket !== sock) return;
            clearHeartbeat();
            if (!closed) scheduleRetry(1_000);
          });
        };
      }
      const connectOnce = client.connect.bind(client);
      client.connect = async () => {
        if (closed || client.connected === true) {
          cancelRetry();
          return;
        }
        cancelRetry();
        const started = Date.now();
        attemptSince = started;
        try {
          await connectOnce();
          retryMs = 1_000;
        } catch (error) {
          if (closed || attemptSince !== started) return;
          console.error(`dingtalk stream reconnect failed, retrying in ${retryMs / 1000}s:`, error);
          scheduleRetry(retryMs);
          retryMs = Math.min(retryMs * 2, 60_000);
        } finally {
          if (attemptSince === started) attemptSince = undefined;
        }
      };
      const watchdog = setInterval(() => {
        if (closed || client.connected !== false) return;
        if (retryTimer !== undefined) return;
        if (attemptSince !== undefined && Date.now() - attemptSince < 60_000) return;
        console.error(
          attemptSince === undefined
            ? "dingtalk stream is down with no reconnect running; reconnecting"
            : "dingtalk stream reconnect stuck for over a minute; starting another",
        );
        void client.connect();
      }, 30_000);
      watchdog.unref?.();
      /** Per inbound message: the conversation it came from and who sent it. */
      const origins = new Map<string, { conversationId: string; staffId?: string; nick?: string }>();
      /** Per group: the reply address of the latest message there, the only send that can @ people. */
      const sessions = new Map<string, { address: string; until: number }>();

      client.registerCallbackListener(TOPIC_ROBOT, (event) => {
        try {
          client.socketCallBackResponse(event.headers.messageId, { success: true });
        } catch {}
        let message: DingtalkMessage;
        try {
          message = JSON.parse(event.data) as DingtalkMessage;
        } catch {
          return;
        }
        const inbound = toInbound(message);
        if (!inbound) return;
        origins.set(inbound.platformId, {
          conversationId: message.conversationId,
          ...(message.senderStaffId ? { staffId: message.senderStaffId } : {}),
          ...(message.senderNick ? { nick: message.senderNick } : {}),
        });
        if (origins.size > 2000) origins.delete(origins.keys().next().value as string);
        if (
          inbound.chat.kind === "group" &&
          message.sessionWebhook &&
          trustedSessionWebhook(message.sessionWebhook) &&
          (message.sessionWebhookExpiredTime ?? 0) > Date.now()
        ) {
          sessions.delete(message.conversationId);
          sessions.set(message.conversationId, {
            address: message.sessionWebhook,
            until: message.sessionWebhookExpiredTime as number,
          });
          if (sessions.size > 500) sessions.delete(sessions.keys().next().value as string);
        }
        events.onMessage(inbound);
      });
      await connectOnce(); // first connect still fails loudly (bad keys, offline at start)

      const sendRobot = async (chat: ChatRef, msgKey: string, param: Record<string, string | string[]>) => {
        const msgParam = JSON.stringify(param);
        if (chat.kind === "dm") {
          await api.call(keys, "v1.0/robot/oToMessages/batchSend", {
            robotCode,
            userIds: [chat.platformId],
            msgKey,
            msgParam,
          });
        } else {
          await api.call(keys, "v1.0/robot/groupMessages/send", {
            robotCode,
            openConversationId: chat.platformId,
            msgKey,
            msgParam,
          });
        }
      };
      const title = (text: string) => text.split("\n")[0]?.slice(0, 40) || "Mingle";
      const sendMarkdown = (chat: ChatRef, text: string) =>
        sendRobot(chat, "sampleMarkdown", { title: title(text), text });
      /**
       * A group message that @-mentions people: `@<staffId>` in the text plus the people's IDs is what
       * DingTalk turns into a mention that notifies. It goes through the reply address of a recent
       * message in that group when there is one, otherwise through the robot send API.
       */
      const sendMentioning = async (chat: ChatRef, text: string, mentions: readonly Mention[]): Promise<boolean> => {
        const session = sessions.get(chat.platformId);
        const ids = [...new Set(mentionSpots(text, mentions).map((s) => s.mention.id))];
        const body = renderMentions(text, mentions, (m) => `@${m.id}`);
        // Without a live reply address (none since the last restart, or expired), the robot send API
        // also mentions people when the markdown carries `atUserIds`: one message, no plain-text fallback.
        const viaRobot = async () => {
          await sendRobot(chat, "sampleMarkdown", { title: title(text), text: body, atUserIds: ids });
          return true;
        };
        if (!session || session.until < Date.now() + 30_000) return viaRobot();
        try {
          await api.sendBySession(keys, session.address, {
            msgtype: "markdown",
            markdown: { title: title(text), text: body },
            at: { atUserIds: ids, isAtAll: false },
          });
          return true;
        } catch (error) {
          // DingTalk answered and turned it down (expired, revoked): nothing went out, send it by robot.
          // Without an answer it may have gone out; let the caller report that rather than send it twice.
          if ((error as { status?: number }).status === undefined) throw error;
          sessions.delete(chat.platformId);
          return viaRobot();
        }
      };
      /** Each file is its own message: an inline image where DingTalk can show one, otherwise a file. */
      const sendFile = async (chat: ChatRef, file: { path: string; name?: string }): Promise<boolean> => {
        const { size } = await stat(file.path);
        if (size === 0 || size > MAX_MEDIA_BYTES) return false;
        const name = file.name ?? basename(file.path);
        const extension = extname(name).toLowerCase();
        const bytes = await readFile(file.path);
        const video = extension === ".mp4" ? await videoPoster(file.path) : undefined;
        if (IMAGE_EXTENSIONS.has(extension)) {
          const mediaId = await api.uploadMedia(keys, { bytes, name }, "image");
          await sendRobot(chat, "sampleImageMsg", { photoURL: mediaId });
        } else if (video) {
          // A video message plays inline in the chat; a file message only offers a download.
          const videoMediaId = await api.uploadMedia(keys, { bytes, name }, "video");
          const picMediaId = await api.uploadMedia(keys, { bytes: video.poster, name: "poster.jpg" }, "image");
          await sendRobot(chat, "sampleVideo", { duration: video.seconds, videoMediaId, videoType: "mp4", picMediaId });
        } else {
          const mediaId = await api.uploadMedia(keys, { bytes, name }, "file");
          await sendRobot(chat, "sampleFile", { mediaId, fileName: name, fileType: extension.slice(1) || "file" });
        }
        return true;
      };

      /**
       * Images sent with text go inside the markdown, so a report reads with its screenshots in place:
       * `![图1](01-list.png)` naming an attached image becomes that upload, and attached images the
       * text does not name are added after it. Other files, and images too large to upload, come back
       * to be sent on their own.
       */
      const embedImages = async (
        text: string,
        files: readonly { path: string; name?: string }[],
      ): Promise<{ text: string; rest: { path: string; name?: string }[] }> => {
        const rest: { path: string; name?: string }[] = [];
        const tail: string[] = [];
        for (const file of files) {
          const name = file.name ?? basename(file.path);
          const { size } = await stat(file.path);
          if (!IMAGE_EXTENSIONS.has(extname(name).toLowerCase()) || size === 0 || size > MAX_MEDIA_BYTES) {
            rest.push(file);
            continue;
          }
          const mediaId = await api.uploadMedia(keys, { bytes: await readFile(file.path), name }, "image");
          const named = new RegExp(
            `(!\\[[^\\]]*\\]\\()(?:[^)\\s]*/)?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`,
            "g",
          );
          if (named.test(text)) text = text.replace(named, `$1${mediaId})`);
          else tail.push(`![${name}](${mediaId})`);
        }
        return { text: tail.length ? `${text}\n\n${tail.join("\n\n")}` : text, rest };
      };

      const emotion = async (platformMessageId: string, action: "reply" | "recall") => {
        const origin = origins.get(platformMessageId);
        if (!origin) return;
        await api.call(keys, `v1.0/robot/emotion/${action}`, {
          robotCode,
          openMsgId: platformMessageId,
          openConversationId: origin.conversationId,
          emotionType: 2,
          emotionName: THINKING,
          textEmotion: {
            emotionId: TEXT_REACTION_ID,
            emotionName: THINKING,
            text: THINKING,
            backgroundId: TEXT_REACTION_BACKGROUND,
          },
        });
      };

      return {
        bot: { id: keys.appKey, name: credentials.name ?? "DingTalk bot" },
        capabilities: () => CAPABILITIES,

        async send(message: OutboundMessage): Promise<SendResult> {
          const degraded: Degradation[] = [];
          let sentAny = false;
          let sentPlatformId = `out-${randomUUID()}`;
          let files = message.files ?? [];
          try {
            if (message.text) {
              const embedded = await embedImages(message.text, files);
              files = embedded.rest;
              let text = fixDingtalkMarkdown(embedded.text);
              let mentions = message.mentions ?? [];
              const origin = message.replyTo ? origins.get(message.replyTo) : undefined;
              // Because group AI live cards are disabled, a group `reply` whose text omits @asker
              // would lose its @-mention. Auto-prepend a clickable @asker unless already mentioned.
              if (message.chat.kind !== "dm" && message.replyTo && origin?.staffId) {
                const label = origin.nick || origin.staffId;
                const withOrigin = mentions.some((m) => m.id === origin.staffId && m.name === label)
                  ? mentions
                  : [{ id: origin.staffId, name: label }, ...mentions];
                const alreadyMentioned =
                  mentionSpots(text, withOrigin).some((s) => s.mention.id === origin.staffId) ||
                  text.includes(`@${origin.staffId}`);
                mentions = withOrigin;
                if (!alreadyMentioned) {
                  text = `@${label} ${text}`;
                }
              }
              const mentioning =
                message.chat.kind !== "dm" && mentions.length > 0 && mentionSpots(text, mentions).length > 0;
              // Prefer DingTalk native group quote-reply (grey quote card + clickable @) when replying
              // with plain text/markdown (no inline uploaded mediaId images embedded into the markdown).
              let quotedOk = false;
              if (message.chat.kind !== "dm" && message.replyTo && quoteReply && embedded.text === message.text) {
                const ids = mentioning ? [...new Set(mentionSpots(text, mentions).map((s) => s.mention.id))] : [];
                const body = mentioning ? renderMentions(text, mentions, (m) => `@${m.id}`) : text;
                const qid = await quoteReply({
                  robotCode,
                  conversationId: message.chat.platformId,
                  replyTo: message.replyTo,
                  text: body,
                  atUserIds: ids,
                  ...(origin?.staffId ? { staffId: origin.staffId } : {}),
                  ...(message.replyToSender ? { refSender: message.replyToSender } : {}),
                }).catch(() => undefined);
                if (qid) {
                  quotedOk = true;
                  sentPlatformId = qid;
                  sentAny = true;
                }
              }
              if (!quotedOk) {
                if (message.replyTo) degraded.push("quote_dropped");
                if (!mentioning || !(await sendMentioning(message.chat, text, mentions))) {
                  await sendMarkdown(message.chat, text);
                  if (mentioning) degraded.push("mentions_plain");
                }
                sentAny = true;
              }
            }
            for (const file of files) {
              if (await sendFile(message.chat, file)) sentAny = true;
              else if (!degraded.includes("files_dropped")) degraded.push("files_dropped");
            }
            if (!sentAny) return { kind: "failed", code: "too_large", retryable: false };
            return { kind: "sent", platformId: sentPlatformId, degraded };
          } catch (error) {
            // The text, or some files, are out already: report what was sent rather than invite a resend.
            if (sentAny) {
              if (!degraded.includes("files_dropped")) degraded.push("files_dropped");
              return { kind: "sent", platformId: `out-${randomUUID()}`, degraded };
            }
            const status = (error as { status?: number }).status ?? 0;
            if (status === 429) return { kind: "failed", code: "rate_limited", retryable: true };
            if (status === 403) return { kind: "failed", code: "forbidden", retryable: false };
            return {
              kind: "failed",
              code: status >= 500 ? "unknown" : "network",
              retryable: status >= 500 || status === 0,
            };
          }
        },

        /** DingTalk shows a "🤔思考中" tag on the message while the agent works; it is removed once done. */
        async react(_chat: ChatRef, platformMessageId: string, state: ReactionState) {
          await emotion(platformMessageId, state === "processing" ? "reply" : "recall").catch(() => {});
        },

        async startLive(chat: ChatRef, live: LiveOptions): Promise<LiveReply | undefined> {
          // DingTalk group AI cards only render non-clickable `<a atId="...">` text and leave
          // orphaned "已回复，见下方消息。" cards when the agent sends real clickable @ mentions.
          // Keep the "🤔思考中" reaction in groups and only open live AI cards in DMs.
          if (chat.kind !== "dm") return undefined;
          const outTrackId = `mingle_${randomUUID()}`;
          const origin = origins.get(live.replyTo);
          const atUserIds = chat.kind !== "dm" && origin?.staffId ? { [origin.staffId]: origin.nick ?? "" } : undefined;
          const withMention = (text: string) =>
            atUserIds
              ? `${Object.entries(atUserIds)
                  // DingTalk draws the `@` of an atId link itself; writing one here showed `@@nick`.
                  .map(([id, nick]) => `<a atId="${escapeHtml(id)}">${escapeHtml(nick)}</a>`)
                  .join(" ")} ${text}`
              : text;
          const data = (text: string, flowStatus: string) => ({
            cardParamMap: {
              flowStatus,
              msgContent: text,
              staticMsgContent: "",
              sys_full_json_obj: JSON.stringify({ order: ["msgContent"] }),
              config: JSON.stringify({ autoLayout: true }),
            },
          });
          const deliver =
            chat.kind === "dm"
              ? {
                  openSpaceId: `dtv1.card//IM_ROBOT.${chat.platformId}`,
                  imRobotOpenDeliverModel: { spaceType: "IM_ROBOT", robotCode },
                }
              : {
                  openSpaceId: `dtv1.card//IM_GROUP.${chat.platformId}`,
                  imGroupOpenDeliverModel: { robotCode, ...(atUserIds ? { atUserIds } : {}) },
                };
          await api.call(keys, "v1.0/card/instances/createAndDeliver", {
            ...deliver,
            outTrackId,
            userIdType: 1,
            cardTemplateId: AI_CARD_TEMPLATE,
            cardData: data(live.initial, "2"),
            callbackType: "STREAM",
            imGroupOpenSpaceModel: { supportForward: true },
            imRobotOpenSpaceModel: { supportForward: true },
          });
          const stream = (content: string, isFinalize: boolean) =>
            api.call(
              keys,
              "v1.0/card/streaming",
              { outTrackId, guid: randomUUID(), key: "msgContent", content, isFull: true, isFinalize, isError: false },
              "PUT",
            );
          return {
            update: async (markdown) => {
              await stream(fixDingtalkMarkdown(markdown), false).catch(() => {});
            },
            finish: async (markdown, mentions) => {
              try {
                const fixed = fixDingtalkMarkdown(markdown);
                const text = withMention(fixed);
                // A card can only @ whom it was delivered to (the asker); anyone else stays plain text.
                const others = mentionSpots(fixed, mentions ?? []).some(
                  (spot) => !atUserIds || !(spot.mention.id in atUserIds),
                );
                await stream(text, true);
                await api.call(
                  keys,
                  "v1.0/card/instances",
                  { outTrackId, cardData: data(text, "3"), cardUpdateOptions: { updateCardDataByKey: true } },
                  "PUT",
                );
                return { kind: "sent", platformId: outTrackId, ...(others ? { degraded: ["mentions_plain"] } : {}) };
              } catch {
                return { kind: "failed", code: "unknown", retryable: false };
              }
            },
          };
        },

        async setTyping() {},

        async download(attachment: InboundAttachment, toPath: string) {
          const { downloadUrl } = await api.call<{ downloadUrl?: string }>(keys, "v1.0/robot/messageFiles/download", {
            downloadCode: attachment.id,
            robotCode,
          });
          if (!downloadUrl) throw new Error("DingTalk returned no download address");
          const response = await fetch(downloadUrl, { signal: AbortSignal.timeout(120_000) });
          if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
          await writeFile(toPath, Buffer.from(await response.arrayBuffer()));
        },

        async listMembers() {
          return [];
        },

        async close() {
          closed = true;
          cancelRetry();
          clearHeartbeat();
          clearInterval(watchdog);
          client.disconnect();
        },
      };
    },
  };
}

/** A `sessionWebhook` from a callback, if it points at DingTalk over HTTPS. */
function trustedSessionWebhook(address: string): string | undefined {
  try {
    const url = new URL(address);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
    if (url.hostname !== "dingtalk.com" && !url.hostname.endsWith(".dingtalk.com")) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Map a DingTalk robot callback to Mingle's shape. Exported for tests. */
export function toInbound(message: DingtalkMessage): InboundMessage | undefined {
  if (!message.msgId || !message.conversationId) return undefined;
  const dm = message.conversationType === "1";
  const senderId = message.senderStaffId ?? message.senderId ?? "";
  if (!senderId) return undefined;
  const parts: string[] = [];
  const attachments: InboundAttachment[] = [];
  if (message.text?.content) parts.push(message.text.content.trim());
  if (message.msgtype === "audio" && message.content?.recognition) parts.push(message.content.recognition);
  if (message.msgtype === "picture" && message.content?.downloadCode) {
    attachments.push({ id: message.content.downloadCode, name: `image-${message.msgId}.png`, mime: "image/png" });
  }
  if (message.msgtype === "file" && message.content?.downloadCode) {
    attachments.push({ id: message.content.downloadCode, name: message.content.fileName ?? `file-${message.msgId}` });
  }
  for (const item of message.content?.richText ?? []) {
    if (item.text) parts.push(item.text);
    if (item.downloadCode)
      attachments.push({
        id: item.downloadCode,
        name: `image-${message.msgId}-${attachments.length}.png`,
        mime: "image/png",
      });
  }
  return {
    platformId: message.msgId,
    // Direct chats are addressed by the sender's staff ID, which is what the send API takes.
    chat: dm
      ? { platformId: senderId, kind: "dm", ...(message.senderNick ? { name: message.senderNick } : {}) }
      : {
          platformId: message.conversationId,
          kind: "group",
          ...(message.conversationTitle ? { name: message.conversationTitle } : {}),
        },
    sender: { id: senderId, name: message.senderNick ?? "", isBot: false },
    text: parts.join("\n").trim(),
    attachments,
    // In groups DingTalk only forwards messages that @ the bot.
    addressedToBot: dm || message.isInAtList !== false,
    mentioned: !dm && message.isInAtList !== false,
    sentAt: message.createAt ?? Date.now(),
  };
}

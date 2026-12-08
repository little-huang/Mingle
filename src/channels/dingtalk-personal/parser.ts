import type { ChatRef, InboundAttachment, InboundMessage, Sender } from "../channel.ts";
import { type Mention, mentionSpots } from "../mention.ts";

/**
 * Pure parsers and bounded deduplication helpers for `dws` personal-account messages.
 *
 * No I/O, no timers, no child processes.
 */

export const STREAM_EVENT_GROUP_ALL = "user_im_message_receive_group_all";
export const STREAM_EVENT_O2O_ALL = "user_im_message_receive_o2o_all";
export const STREAM_EVENT_AT = "user_im_message_receive_at";

export interface ParseMessageOptions {
  readonly botIds?: ReadonlySet<string> | readonly string[];
  readonly now?: () => number;
}

export interface AttachmentHandle {
  readonly type: "mediaId";
  readonly resourceId: string;
  readonly messageId: string;
  readonly conversationId: string;
}

export type DedupeDecision = "accept" | "upgrade" | "duplicate";

interface SeenEntry {
  addressedToBot: boolean;
  mentioned: boolean;
}

/**
 * Bounded deduplicator for `dws` messages across stream events (`group_all` + `at`) and
 * overlapping poll windows.
 *
 * When `group_all` arrives first without a mention and `at` arrives afterward for the same
 * `message_id`, `check()` returns `"upgrade"` so the `@` signal is never silently dropped.
 */
export class EventDeduper {
  private readonly seen: Map<string, SeenEntry>;
  private readonly maxSize: number;

  constructor(maxSize = 5_000) {
    this.seen = new Map();
    this.maxSize = Math.max(1, maxSize);
  }

  get size(): number {
    return this.seen.size;
  }

  has(messageId: string): boolean {
    return this.seen.has(messageId);
  }

  clear(): void {
    this.seen.clear();
  }

  check(messageId: string, flags: { readonly addressedToBot: boolean; readonly mentioned?: boolean }): DedupeDecision {
    const mentioned = Boolean(flags.mentioned);
    const addressedToBot = Boolean(flags.addressedToBot || mentioned);
    const existing = this.seen.get(messageId);

    if (!existing) {
      if (this.seen.size >= this.maxSize) {
        const oldest = this.seen.keys().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
      this.seen.set(messageId, { addressedToBot, mentioned });
      return "accept";
    }

    const upgradesMention = !existing.mentioned && mentioned;
    const upgradesAddressed = !existing.addressedToBot && addressedToBot;
    if (upgradesMention || upgradesAddressed) {
      existing.mentioned = existing.mentioned || mentioned;
      existing.addressedToBot = existing.addressedToBot || addressedToBot;
      // Refresh recency in bounded LRU map.
      this.seen.delete(messageId);
      this.seen.set(messageId, existing);
      return "upgrade";
    }

    return "duplicate";
  }
}

/** Encodes the three identifiers `dws chat message download-media` requires into `InboundAttachment.id`. */
export function encodeAttachmentHandle(handle: AttachmentHandle): string {
  return JSON.stringify(handle);
}

/** Decodes an `InboundAttachment.id` produced by `encodeAttachmentHandle`. */
export function decodeAttachmentHandle(id: string): AttachmentHandle | undefined {
  try {
    const parsed = JSON.parse(id) as unknown;
    if (!isRecord(parsed)) return undefined;
    const resourceId = asNonEmptyString(parsed.resourceId);
    const messageId = asNonEmptyString(parsed.messageId);
    const conversationId = asNonEmptyString(parsed.conversationId);
    if (!resourceId || !messageId || !conversationId) return undefined;
    return { type: "mediaId", resourceId, messageId, conversationId };
  } catch {
    return undefined;
  }
}

/**
 * Parses one flattened NDJSON line from:
 * `dws event consume user_im_message_receive_group_all user_im_message_receive_o2o_all user_im_message_receive_at --flatten --format ndjson`.
 */
export function parseDwsEventLine(
  line: string,
  selfIds: ReadonlySet<string> | readonly string[],
  selfNames: ReadonlySet<string> | readonly string[],
  options: ParseMessageOptions = {},
): InboundMessage | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;

  const eventType = resolveEventType(raw);
  if (eventType !== STREAM_EVENT_GROUP_ALL && eventType !== STREAM_EVENT_O2O_ALL && eventType !== STREAM_EVENT_AT) {
    return undefined;
  }

  const messageId = asNonEmptyString(raw.message_id ?? raw.messageId);
  const conversationId = asNonEmptyString(raw.conversation_id ?? raw.conversationId);
  if (!messageId || !conversationId) return undefined;

  const selfIdSet = toSet(selfIds);
  const selfNameSet = toSet(selfNames);
  const botIdSet = toSet(options.botIds ?? []);
  const now = options.now ?? Date.now;

  const senderId =
    asNonEmptyString(raw.sender_open_dingtalk_id ?? raw.senderOpenDingTalkId ?? raw.sender_id ?? raw.senderId) ?? "";
  if (senderId && selfIdSet.has(senderId)) return undefined;

  const senderName = asNonEmptyString(raw.sender) ?? senderId;
  const rawText = extractContent(raw.content ?? raw.text);
  const attachments = extractAttachments(raw, conversationId, messageId);
  if (!rawText.trim() && attachments.length === 0) return undefined;

  const quoted = isRecord(raw.quoted_message)
    ? raw.quoted_message
    : isRecord(raw.quotedMessage)
      ? raw.quotedMessage
      : undefined;
  const replyTo = quoted ? asNonEmptyString(quoted.message_id ?? quoted.messageId) : undefined;
  const quotedSenderId = quoted
    ? asNonEmptyString(
        quoted.sender_open_dingtalk_id ?? quoted.senderOpenDingTalkId ?? quoted.sender_id ?? quoted.senderId,
      )
    : undefined;
  const quotedSelf = Boolean(quotedSenderId && selfIdSet.has(quotedSenderId));

  const { cleanedText, mentionedByName } = stripSelfMentions(rawText, selfNameSet);
  const isDm = eventType === STREAM_EVENT_O2O_ALL;
  const isAtEvent = eventType === STREAM_EVENT_AT;
  const mentioned = isAtEvent || mentionedByName;
  const addressedToBot = isDm || mentioned || quotedSelf;

  const chatName = asNonEmptyString(raw.conversation_title ?? raw.chat_name ?? raw.conversationName);
  const chat: ChatRef = {
    platformId: conversationId,
    kind: isDm ? "dm" : "group",
    ...(chatName ? { name: chatName } : {}),
  };

  const sender: Sender = {
    id: senderId || senderName || "unknown",
    name: senderName || senderId || "unknown",
    isBot: isBotSender(raw.sender_type ?? raw.senderType, senderId, botIdSet),
  };

  const sentAt = parseTimestamp(raw.event_time ?? raw.create_time ?? raw.timestamp, now);

  return {
    platformId: messageId,
    chat,
    sender,
    text: cleanedText,
    attachments,
    ...(replyTo ? { replyTo } : {}),
    addressedToBot,
    mentioned,
    sentAt,
  };
}

/**
 * Parses one message entry from `dws chat +chat-messages --format json` (`im.message-list.v1`).
 */
export function parsePolledMessage(
  raw: unknown,
  chat: ChatRef,
  selfIds: ReadonlySet<string> | readonly string[],
  selfNames: ReadonlySet<string> | readonly string[],
  botIds: ReadonlySet<string> | readonly string[] = [],
  now: () => number = Date.now,
): InboundMessage | undefined {
  if (!isRecord(raw)) return undefined;

  const messageId = asNonEmptyString(raw.messageId ?? raw.message_id);
  const conversationId = asNonEmptyString(raw.conversationId ?? raw.conversation_id) ?? chat.platformId;
  if (!messageId || !conversationId) return undefined;

  const selfIdSet = toSet(selfIds);
  const selfNameSet = toSet(selfNames);
  const botIdSet = toSet(botIds);

  const senderId =
    asNonEmptyString(raw.senderId ?? raw.senderOpenDingTalkId ?? raw.sender_open_dingtalk_id ?? raw.sender_id) ?? "";
  if (senderId && selfIdSet.has(senderId)) return undefined;

  const senderName = asNonEmptyString(raw.sender) ?? senderId;
  const rawText = extractContent(raw.text ?? raw.content);
  const attachments = extractAttachments(raw, conversationId, messageId);
  if (!rawText.trim() && attachments.length === 0) return undefined;

  const quoted = isRecord(raw.quotedMessage)
    ? raw.quotedMessage
    : isRecord(raw.quoted_message)
      ? raw.quoted_message
      : undefined;
  const replyTo = quoted ? asNonEmptyString(quoted.messageId ?? quoted.message_id) : undefined;
  const quotedSenderId = quoted
    ? asNonEmptyString(
        quoted.senderId ?? quoted.senderOpenDingTalkId ?? quoted.sender_open_dingtalk_id ?? quoted.sender_id,
      )
    : undefined;
  const quotedSelf = Boolean(quotedSenderId && selfIdSet.has(quotedSenderId));

  const { cleanedText, mentionedByName } = stripSelfMentions(rawText, selfNameSet);
  const mentioned = mentionedByName;
  const addressedToBot = chat.kind === "dm" || mentioned || quotedSelf;

  const sender: Sender = {
    id: senderId || senderName || "unknown",
    name: senderName || senderId || "unknown",
    isBot: isBotSender(raw.senderType ?? raw.sender_type, senderId, botIdSet),
  };

  const sentAt = parseTimestamp(raw.createTime ?? raw.create_time ?? raw.timestamp, now);

  return {
    platformId: messageId,
    chat: {
      ...chat,
      platformId: conversationId,
    },
    sender,
    text: cleanedText,
    attachments,
    ...(replyTo ? { replyTo } : {}),
    addressedToBot,
    mentioned,
    sentAt,
  };
}

/** Parses an epoch ms, epoch seconds, numeric string, or RFC3339/ISO timestamp into epoch ms. */
export function parseTimestamp(value: unknown, fallbackNow: () => number = Date.now): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallbackNow();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n > 1e12 ? Math.trunc(n) : Math.trunc(n * 1000);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackNow();
}

function resolveEventType(raw: Record<string, unknown>): string | undefined {
  const type = asNonEmptyString(raw.type);
  if (type && type !== "event") return type;
  return asNonEmptyString(raw.event_type ?? raw.eventType);
}

function stripSelfMentions(
  rawText: string,
  selfNames: ReadonlySet<string>,
): { readonly cleanedText: string; readonly mentionedByName: boolean } {
  if (!selfNames.size || !rawText.includes("@")) {
    return { cleanedText: rawText.trim(), mentionedByName: false };
  }
  const mentions: Mention[] = [];
  for (const name of selfNames) {
    if (name) mentions.push({ id: name, name });
  }
  const spots = mentionSpots(rawText, mentions);
  if (spots.length === 0) {
    return { cleanedText: rawText.trim(), mentionedByName: false };
  }
  let out = "";
  let at = 0;
  for (const spot of spots) {
    out += rawText.slice(at, spot.start);
    at = spot.end;
  }
  out += rawText.slice(at);
  return {
    cleanedText: out.replace(/^[ \t]+|[ \t]+$/g, "").replace(/[ \t]{2,}/g, " "),
    mentionedByName: true,
  };
}

function extractAttachments(
  raw: Record<string, unknown>,
  conversationId: string,
  messageId: string,
): InboundAttachment[] {
  const list = Array.isArray(raw.resourceRefs)
    ? raw.resourceRefs
    : Array.isArray(raw.resource_refs)
      ? raw.resource_refs
      : Array.isArray(raw.attachments)
        ? raw.attachments
        : [];
  const out: InboundAttachment[] = [];

  for (const item of list) {
    if (!isRecord(item)) continue;
    const resourceId = asNonEmptyString(item.mediaId ?? item.media_id ?? item.resourceId ?? item.resource_id);
    if (!resourceId) continue;
    const name = asNonEmptyString(item.fileName ?? item.file_name ?? item.name) ?? "attachment";
    const size = asPositiveNumber(item.size ?? item.fileSize ?? item.file_size);
    const mime = asNonEmptyString(item.mime ?? item.mimeType ?? item.mime_type ?? item.contentType);
    out.push({
      id: encodeAttachmentHandle({ type: "mediaId", resourceId, messageId, conversationId }),
      name,
      ...(size !== undefined ? { size } : {}),
      ...(mime ? { mime } : {}),
    });
  }

  const singleMediaId = asNonEmptyString(raw.media_id ?? raw.mediaId);
  if (singleMediaId && out.length === 0) {
    const name = asNonEmptyString(raw.file_name ?? raw.fileName) ?? "attachment";
    out.push({
      id: encodeAttachmentHandle({ type: "mediaId", resourceId: singleMediaId, messageId, conversationId }),
      name,
    });
  }

  return out;
}

function extractContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    const text = asNonEmptyString(value.text ?? value.content);
    if (text) return text;
  }
  return "";
}

function isBotSender(senderType: unknown, senderId: string, botIds: ReadonlySet<string>): boolean {
  if (typeof senderType === "string") {
    const normalized = senderType.trim().toLowerCase();
    if (normalized === "bot" || normalized === "robot" || normalized === "app") return true;
  }
  return senderId.length > 0 && botIds.has(senderId);
}

function toSet(values: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (values instanceof Set) return values;
  const out = new Set<string>();
  for (const v of values) {
    const trimmed = v.trim();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

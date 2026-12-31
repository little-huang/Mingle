import { statSync } from "node:fs";
import { basename } from "node:path";
import type { ChannelConnection, ChatRef, Degradation, Sender, SendResult } from "../channels/channel.ts";
import { codeRanges, type Mention, mentionSpots } from "../channels/mention.ts";
import {
  type Chat,
  type Connection,
  type Contact,
  contactName,
  type Message,
  type OutboundDraft,
  type Store,
} from "../store/store.ts";
import type { OutboundPolicyMode } from "./ding-rules.ts";
import { MingleError, notFound } from "./errors.ts";
import type { LiveReplies } from "./live.ts";
import { evaluateOutbound } from "./safety.ts";

export interface SendRequest {
  readonly chatId: string;
  readonly text: string;
  /** Mingle message ID to quote. */
  readonly replyTo?: string | undefined;
  /** Raw platform message ID to quote when the original message is not in Mingle's store (e.g. bridged bot message). */
  readonly replyToPlatformId?: string | undefined;
  /** Optional platform sender ID of `replyToPlatformId` (e.g. DingTalk `senderOpenDingTalkId`). */
  readonly replyToSender?: string | undefined;
  readonly files?: readonly string[] | undefined;
  /** Mingle's own word in the chat, not the agent's answer: it settles none of the chat's messages. */
  readonly notice?: boolean;
  /**
   * Mingle answering one message itself (`/stop`, the paused note): it answers that message only,
   * not what the same person sent before it.
   */
  readonly quotedOnly?: boolean;
  /** Sent by the line working on this task (docs/spec.md 4.13): replies to it go back to that line. */
  readonly lineTaskId?: string | undefined;
  /**
   * Reply to `replyTo` in a thread under it, opening one where the chat app can (docs/spec.md 4.13).
   * `title` names the thread where threads have names. Elsewhere a plain reply.
   */
  readonly inThread?: { readonly title: string } | undefined;
  /** An outcome for the whole chat, not only the thread under `replyTo` (`OutboundMessage.inChat`). */
  readonly inChat?: boolean | undefined;
  /** Internal only: owner explicitly approved an outbound draft. Hard blocks still apply. */
  readonly bypassDraft?: boolean | undefined;
}

export type Sent = (connectionId: string, chats: readonly string[], platformIds: readonly string[]) => void;

export interface SendReport {
  readonly messages: readonly Message[];
  readonly state: "sent" | "uncertain" | "draft";
  readonly draftId?: string;
  readonly degraded: readonly Degradation[];
  /** The people the text @-mentions, by contact ID and the name as written. */
  readonly mentioned: readonly { readonly contact: string; readonly name: string }[];
  /** `@words` that are nobody here: they went out as plain text. */
  readonly unmatched: readonly string[];
  /** The thread the message went into, when sending it opened one (`SendRequest.inThread`). */
  readonly thread?: string;
}

const MEMBER_CACHE_TTL_MS = 10 * 60_000;

/** Everything an agent sends goes through here: lookup, safety checks, splitting, retries, and marking messages answered. */
export class Outbox {
  private readonly store: Store;
  private readonly live: (connectionId: string) => ChannelConnection | undefined;
  private readonly retryDelaysMs: readonly number[];

  private readonly replies: LiveReplies | undefined;
  /** Whether the harness only queued a message behind the agent's running turn (unseen so far). */
  private readonly queued: (agentId: string, messageId: string) => boolean;
  private readonly memberCache = new Map<string, { readonly members: readonly Sender[]; readonly at: number }>();
  private readonly approvingDrafts = new Set<string>();
  /** A message went out, under these platform IDs, into a chat known by these platform IDs. */
  private readonly onSent: Sent | undefined;

  constructor(
    store: Store,
    live: (connectionId: string) => ChannelConnection | undefined,
    retryDelaysMs: readonly number[] = [1000, 3000, 9000],
    replies?: LiveReplies,
    queued: (agentId: string, messageId: string) => boolean = () => false,
    onSent?: Sent,
  ) {
    this.onSent = onSent;
    this.store = store;
    this.live = live;
    this.retryDelaysMs = retryDelaysMs;
    this.replies = replies;
    this.queued = queued;
  }

  async send(agentId: string, request: SendRequest): Promise<SendReport> {
    const { store } = this;
    const chat = store.agentChat(agentId, request.chatId);
    if (!chat) throw notFound("chat", request.chatId);
    const connection = store.connection(chat.connectionId);
    const live = this.live(chat.connectionId);
    if (!connection || !live) {
      throw new MingleError(
        "not_connected",
        `the ${connection?.platform ?? "chat app"} connection is offline; it reconnects on its own, try again in a minute`,
        503,
      );
    }
    let quoted: Message | undefined;
    if (request.replyTo) {
      quoted = store.message(request.replyTo);
      if (!quoted || quoted.chatId !== chat.id) throw notFound("message", request.replyTo);
    }
    const text = request.text.trim();
    if (!text && !request.files?.length) {
      throw new MingleError("empty_message", "pass the message body on standard input, or attach a file with --file");
    }

    // `@name` in a group is a mention of whoever has that name there (docs/spec.md 4.2).
    const found =
      chat.kind !== "dm" && !request.notice && text.includes("@")
        ? resolveMentions(text, store.mentionCandidates(chat))
        : { mentions: [], mentioned: [], unmatched: [] };
    let ref: ChatRef = { platformId: chat.platformId, kind: chat.kind, ...(chat.name ? { name: chat.name } : {}) };

    // Outbound safety & draft approval gate (single boundary for all IM platforms; skipped only for built-in local chat).
    // Hard blocks (nosend/exclude/blacklist/banned words) apply even to notices and draft approvals.
    if (connection.platform !== "local") {
      const decision = await this.evaluateChatOutbound(agentId, chat, connection.platform, live, ref, {
        text,
        unmatchedMentions: found.unmatched,
        bypassDraft: Boolean(request.bypassDraft),
        isNotice: Boolean(request.notice),
      });
      if (decision.kind === "block") {
        throw new MingleError(decision.code, decision.detail, 403);
      }
      if (decision.kind === "draft") {
        const draft = store.insertDraft({
          agentId,
          chatId: chat.id,
          replyTo: quoted?.id ?? null,
          body: text,
          files: request.files ?? [],
          lineTaskId: request.lineTaskId ?? null,
          inThread: request.inThread ?? null,
          inChat: Boolean(request.inChat),
        });
        return {
          messages: [],
          state: "draft",
          draftId: draft.id,
          degraded: [],
          mentioned: found.mentioned,
          unmatched: found.unmatched,
        };
      }
    }

    const mentions = found.mentions.length ? { mentions: found.mentions } : {};
    const chunks = split(text, live.capabilities().maxTextLength);
    const sent: Message[] = [];
    let thread: string | undefined;
    const degraded = new Set<Degradation>(chunks.length > 1 ? ["text_split"] : []);
    if (found.mentions.length && !live.capabilities().mentions) degraded.add("mentions_plain");
    const report = (state: SendReport["state"]): SendReport => ({
      messages: sent,
      state,
      degraded: [...degraded],
      mentioned: found.mentioned,
      unmatched: found.unmatched,
      ...(thread ? { thread } : {}),
    });
    for (const [i, chunk] of chunks.entries()) {
      const last = i === chunks.length - 1;
      const files = last && request.files?.length ? request.files.map((path) => ({ path })) : undefined;
      const record = store.insertOutbound({
        chatId: chat.id,
        body: chunk,
        replyTo: i === 0 ? (quoted?.id ?? null) : null,
        ...(request.notice ? { notice: true } : {}),
        ...(request.lineTaskId ? { lineTaskId: request.lineTaskId } : {}),
        // Kept with the message, so the console can show what went with it.
        ...(files ? { attachments: files.map((f) => sentFile(f.path)) } : {}),
      });
      // Opening a thread or broadcasting a line's result back to the chat must go through send(),
      // not into an existing live reply card/placeholder (which cannot open a thread or broadcast).
      const opening =
        i === 0 && quoted?.platformId && request.inThread && chat.kind === "group" && live.capabilities().threads;
      // The first piece of a reply goes into the live reply opened for that message, if any.
      // Mingle's own word is not the answer the live reply waits for.
      const intoLive =
        i === 0 && quoted && chunk && !request.notice && !opening && !request.inChat
          ? await this.replies?.answer(quoted.id, chunk, found.mentions)
          : undefined;
      let result: SendResult;
      if (intoLive) {
        result = files
          ? await this.attempt(live, {
              chat: ref,
              text: "",
              files,
              ...(quoted?.platformId ? { replyTo: quoted.platformId } : {}),
            })
          : intoLive;
        if (result.kind === "sent" && intoLive.kind === "sent" && files)
          // The answer is the live reply; the files went after it, as messages of their own.
          result = {
            ...result,
            platformId: intoLive.platformId,
            platformIds: [intoLive.platformId, ...sentIds(result)],
          };
      } else {
        // The first piece opens the thread; the rest follow it there.
        const replyPlatformId = quoted?.platformId ?? request.replyToPlatformId;
        result = await this.attempt(live, {
          chat: ref,
          text: chunk,
          ...mentions,
          ...(i === 0 && replyPlatformId ? { replyTo: replyPlatformId } : {}),
          ...(i === 0 && replyPlatformId && request.replyToSender ? { replyToSender: request.replyToSender } : {}),
          ...(opening ? { inThread: request.inThread } : {}),
          ...(i === 0 && quoted && request.inChat ? { inChat: true as const } : {}),
          ...(files ? { files } : {}),
        });
      }
      if (result.kind === "sent") {
        if (result.chat && result.chat !== chat.platformId) {
          store.renameChatPlatformId(chat.id, result.chat);
          ref = { ...ref, platformId: result.chat };
        }
        if (result.thread) {
          const opened = store.upsertChat({
            connectionId: chat.connectionId,
            platformId: result.thread.platformId,
            kind: "thread",
            name: result.thread.name,
            parentId: chat.kind === "thread" ? (chat.parentId ?? undefined) : chat.id,
          });
          thread = opened.id;
          ref = result.thread;
        }
        if (thread) store.setMessageChat(record.id, thread);
        store.setOutboundResult(record.id, "sent", result.platformId);
        this.recordSent(record.id, chat.connectionId, ref, result.platformId, sentIds(result));
        for (const d of result.degraded ?? []) degraded.add(d);
        sent.push(store.message(record.id) as Message);
        continue;
      }
      if (result.kind === "uncertain") {
        store.setOutboundResult(record.id, "uncertain", null);
        sent.push(store.message(record.id) as Message);
        if (!request.notice) this.markAnswered(agentId, chat.id, quoted, request, found.mentions);
        return report("uncertain");
      }
      const why = result.detail ? ` (${connection.platform}: ${result.detail})` : "";
      if (result.textSent) {
        // The person has the text; only the files are missing. Say so, so nobody sends it twice.
        store.setOutboundResult(record.id, "sent", result.textSent.platformId);
        this.recordSent(record.id, chat.connectionId, ref, result.textSent.platformId, []);
        if (!request.notice) this.markAnswered(agentId, chat.id, quoted, request, found.mentions);
        throw new MingleError(
          `send_${result.code}`,
          `the text was delivered but the file was not${why}: ${failureNext(result.code, "file")}. ` +
            "Do not send the text again; send only the file with --file and no text, or tell the person it could not be attached",
          502,
        );
      }
      store.setOutboundResult(record.id, "failed", null);
      throw new MingleError(`send_${result.code}`, `${failureNext(result.code, "message")}${why}`, 502);
    }
    if (!request.notice) {
      this.markAnswered(agentId, chat.id, quoted, request, found.mentions);
      this.maybeRegisterReplyWatch(agentId, connection, chat, text, sent, quoted, found.mentions, request.lineTaskId);
    }
    return report("sent");
  }

  /**
   * Every message one send became (the text, then each file) finds the stored message: a reply to
   * any of them quotes it. Other bots of this computer's learn who sent it.
   */
  private recordSent(id: string, connectionId: string, ref: ChatRef, primary: string, all: readonly string[]): void {
    const others = [...new Set(all)].filter((p) => p && p !== primary);
    if (others.length) this.store.addMessagePlatformIds(id, others);
    const chatId = this.store.message(id)?.chatId;
    const stored = chatId ? this.store.chat(chatId) : undefined;
    const parent = stored?.parentId ? this.store.chat(stored.parentId)?.platformId : ref.parent?.platformId;
    const chats = [ref.platformId, ...(parent ? [parent] : [])];
    this.onSent?.(connectionId, chats, [primary, ...others]);
  }

  /** Auto-register a multi-item reply watch on outbound IM sends when Mingle Ding reply-watch is active. */
  private maybeRegisterReplyWatch(
    agentId: string,
    connection: Connection,
    chat: Chat,
    text: string,
    sent: readonly Message[],
    quoted: Message | undefined,
    mentions: readonly Mention[],
    lineTaskId?: string,
  ): void {
    if (connection.platform === "local" || sent.length === 0) return;
    const summaryLine = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (!summaryLine) return;
    const { config: dingCfg, explicit } = this.store.dingConfig(agentId);
    const applyDingRules = explicit || (connection.platform as string) === "dingtalk-personal";
    if (!applyDingRules || !dingCfg.replyWatch.enabled || dingCfg.replyWatch.defaultUrgency === "off") return;

    const targets: { readonly platformId: string; readonly name: string | null }[] = [];
    const seen = new Set<string>();
    const addTarget = (platformId: string | null | undefined, fallbackName?: string | null) => {
      if (!platformId || platformId === connection.ownerId || seen.has(platformId)) return;
      const contact = this.store.contactByPlatformId(chat.connectionId, platformId);
      if (contact?.isBot) return;
      seen.add(platformId);
      targets.push({ platformId, name: contactName(contact) ?? fallbackName ?? null });
    };

    if (chat.kind === "dm") {
      addTarget(chat.peerId, chat.name);
    } else if (mentions.length > 0) {
      for (const m of mentions) addTarget(m.id, m.name);
    } else if (quoted?.direction === "in") {
      addTarget(quoted.senderId, quoted.senderName);
    }
    if (targets.length === 0) return;

    const firstSent = sent[0] as Message;
    const sentMessageIds = [...new Set(sent.flatMap((m) => (m.platformId ? [m.id, m.platformId] : [m.id])))];
    const firstDelayMin = dingCfg.replyWatch.backoffMinutes[0] ?? 5;
    const nextCheckAt = firstSent.createdAt + firstDelayMin * 60_000;
    const targetChatId = firstSent.chatId;

    for (const target of targets) {
      this.store.upsertReplyWatch({
        agentId,
        chatId: targetChatId,
        targetPlatformId: target.platformId,
        targetName: target.name,
        sentMessageId: firstSent.id,
        sentMessageIds,
        lineTaskId: lineTaskId ?? null,
        summary: summaryLine.slice(0, 120),
        urgency: dingCfg.replyWatch.defaultUrgency,
        ackCompletes: dingCfg.replyWatch.defaultAckCompletes,
        maxChases: dingCfg.replyWatch.maxChases,
        nextCheckAt,
      });
    }
  }

  /** Clear cached group rosters (call when blacklist entries change). */
  clearMemberCache(): void {
    this.memberCache.clear();
  }

  /**
   * Whether Mingle may immediately emit live cards, reactions, or status notes into this chat
   * (false for nosend, exclude, draft chats, or chats matching a blacklisted member).
   */
  canEmitLive(agentId: string, chatId: string): boolean | Promise<boolean> {
    const chat = this.store.agentChat(agentId, chatId);
    if (!chat) return false;
    const connection = this.store.connection(chat.connectionId);
    if (!connection) return false;
    if (connection.platform === "local") return true;
    const live = this.live(chat.connectionId);
    if (!live) return false;
    const { config, explicit } = this.store.dingConfig(agentId);
    const explicitPolicy = this.store.chatOutboundPolicy(chat.id);
    const isPersonal = (connection.platform as string) === "dingtalk-personal";
    const effectivePolicy: OutboundPolicyMode =
      explicitPolicy ??
      (isPersonal || explicit
        ? chat.kind === "dm"
          ? config.outbound.defaultNewDmMode
          : config.outbound.defaultNewGroupMode
        : "auto");
    if (effectivePolicy !== "auto") return false;
    if (this.store.blockedSendContacts(agentId).length === 0) return true;
    const ref: ChatRef = { platformId: chat.platformId, kind: chat.kind, ...(chat.name ? { name: chat.name } : {}) };
    return this.evaluateChatOutbound(agentId, chat, connection.platform, live, ref, {
      text: "",
      unmatchedMentions: [],
      bypassDraft: false,
      isNotice: false,
    }).then((decision) => decision.kind === "allow");
  }

  /** Approve a pending outbound draft (with optional edited text), still enforcing all hard safety blocks. */
  async approveDraft(
    agentId: string,
    draftId: string,
    editedBody?: string,
  ): Promise<{ readonly draft: OutboundDraft; readonly report: SendReport }> {
    const draft = this.store.draft(draftId);
    if (!draft || draft.agentId !== agentId) throw notFound("draft", draftId);
    if (draft.status !== "pending") {
      throw new MingleError("draft_already_resolved", `draft ${draftId} is already ${draft.status}`, 409);
    }
    if (this.approvingDrafts.has(draftId)) {
      throw new MingleError("draft_already_resolving", `draft ${draftId} is already being sent`, 409);
    }
    this.approvingDrafts.add(draftId);
    try {
      const text = (editedBody ?? draft.body).trim();
      const report = await this.send(agentId, {
        chatId: draft.chatId,
        text,
        replyTo: draft.replyTo ?? undefined,
        files: draft.files.length ? draft.files : undefined,
        lineTaskId: draft.lineTaskId ?? undefined,
        inThread: draft.inThread ?? undefined,
        inChat: draft.inChat || undefined,
        bypassDraft: true,
      });
      // Resolve as sent for both "sent" and "uncertain" so an uncertain delivery is never double-sent.
      const firstId = report.messages[0]?.id ?? null;
      this.store.resolveDraft(draft.id, "sent", firstId, text);
      return { draft: this.store.draft(draft.id) as OutboundDraft, report };
    } finally {
      this.approvingDrafts.delete(draftId);
    }
  }

  /** Discard a pending outbound draft without sending it. */
  discardDraft(agentId: string, draftId: string): OutboundDraft {
    const draft = this.store.draft(draftId);
    if (!draft || draft.agentId !== agentId) throw notFound("draft", draftId);
    if (draft.status !== "pending") {
      throw new MingleError("draft_already_resolved", `draft ${draftId} is already ${draft.status}`, 409);
    }
    this.store.resolveDraft(draft.id, "discarded");
    return this.store.draft(draft.id) as OutboundDraft;
  }

  private async evaluateChatOutbound(
    agentId: string,
    chat: NonNullable<ReturnType<Store["agentChat"]>>,
    platform: string,
    live: ChannelConnection,
    ref: ChatRef,
    opts: {
      readonly text: string;
      readonly unmatchedMentions: readonly string[];
      readonly bypassDraft: boolean;
      readonly isNotice: boolean;
    },
  ) {
    const { config, explicit } = this.store.dingConfig(agentId);
    const explicitPolicy = this.store.chatOutboundPolicy(chat.id);
    const isPersonal = platform === "dingtalk-personal";
    const policy: OutboundPolicyMode =
      explicitPolicy ??
      (isPersonal || explicit
        ? chat.kind === "dm"
          ? config.outbound.defaultNewDmMode
          : config.outbound.defaultNewGroupMode
        : "auto");
    const blockedContacts = this.store.blockedSendContacts(agentId);
    let members: readonly Sender[] | undefined;
    let membersVerified = false;
    if (blockedContacts.length > 0 && chat.kind !== "dm") {
      const verified = await this.verifyGroupMembers(chat, ref, live);
      members = verified.members;
      membersVerified = verified.verified;
    }
    const peerNames: string[] = [];
    if (blockedContacts.length > 0 && chat.kind === "dm") {
      const contact = chat.peerId ? this.store.contactByPlatformId(chat.connectionId, chat.peerId) : undefined;
      for (const n of [contact?.name, contact?.alias, contact?.personName]) {
        if (n) peerNames.push(n);
      }
      // Also check recent inbound sender names in this DM in case contact was not updated yet.
      for (const m of this.store.chatMessages(chat.id, 10)) {
        if (m.direction === "in" && m.senderName) peerNames.push(m.senderName);
      }
    }
    const effectiveConfig =
      explicit || isPersonal ? config : { ...config, outbound: { ...config.outbound, blockPlainAt: false } };
    return evaluateOutbound({
      chatKind: chat.kind,
      chatName: chat.name,
      peerId: chat.peerId,
      peerNames,
      policy,
      text: opts.text,
      unmatchedMentions: opts.unmatchedMentions,
      blockedContacts,
      members,
      membersVerified,
      config: effectiveConfig,
      bypassDraft: opts.bypassDraft,
      isNotice: opts.isNotice,
    });
  }

  private async verifyGroupMembers(
    chat: NonNullable<ReturnType<Store["agentChat"]>>,
    ref: ChatRef,
    live: ChannelConnection,
  ): Promise<{ readonly members: readonly Sender[]; readonly verified: boolean }> {
    // For threads, verify membership of the parent group.
    const targetChat = chat.kind === "thread" && chat.parentId ? (this.store.chat(chat.parentId) ?? chat) : chat;
    const targetRef: ChatRef =
      targetChat.id === chat.id
        ? ref
        : {
            platformId: targetChat.platformId,
            kind: targetChat.kind,
            ...(targetChat.name ? { name: targetChat.name } : {}),
          };
    const cached = this.memberCache.get(targetChat.id);
    if (cached && Date.now() - cached.at < MEMBER_CACHE_TTL_MS) {
      return { members: cached.members, verified: true };
    }
    if (!live.capabilities().listMembers) {
      // Even when platform cannot list all members, still check known speakers in THIS chat against the blacklist.
      const known: Sender[] = this.store
        .mentionCandidates(targetChat)
        .filter((c) => c.spoke)
        .map((c) => ({
          id: c.platformId,
          name: c.personName || c.alias || c.name || "",
          isBot: c.isBot,
        }));
      return { members: known, verified: false };
    }
    try {
      const members = await live.listMembers(targetRef);
      this.memberCache.set(targetChat.id, { members, at: Date.now() });
      return { members, verified: true };
    } catch {
      const known: Sender[] = this.store
        .mentionCandidates(targetChat)
        .filter((c) => c.spoke)
        .map((c) => ({
          id: c.platformId,
          name: c.personName || c.alias || c.name || "",
          isBot: c.isBot,
        }));
      return { members: known, verified: false };
    }
  }

  private async attempt(
    live: ChannelConnection,
    message: Parameters<ChannelConnection["send"]>[0],
  ): Promise<SendResult> {
    let result = await live.send(message);
    // Once the text is out, retries carry only the files.
    const textSent = result.kind === "failed" ? result.textSent : undefined;
    for (const delay of this.retryDelaysMs) {
      if (result.kind !== "failed" || !result.retryable) break;
      await new Promise((r) => setTimeout(r, delay));
      result = await live.send(textSent ? { ...message, text: "" } : message);
    }
    if (!textSent) return result;
    if (result.kind === "sent")
      return { ...result, platformId: textSent.platformId, platformIds: [textSent.platformId, ...sentIds(result)] };
    if (result.kind === "failed") return { ...result, textSent };
    return result;
  }

  /**
   * A reply answers the quoted message, and what the same person sent just before it in that chat:
   * a screenshot, then a line about it, answered once under the last one. A plain send answers what
   * the agent has seen in that chat. Neither answers what the harness queued behind the running
   * turn: the model has not read it yet, and once marked replied a session restart could no longer
   * hand it back, so it would be lost.
   */
  private markAnswered(
    agentId: string,
    chatId: string,
    quoted: Message | undefined,
    request: Pick<SendRequest, "quotedOnly" | "lineTaskId"> = {},
    mentions: readonly Mention[] = [],
  ): void {
    // A send that @-mentions people answers what those people asked, not everyone in the chat:
    // otherwise a message to one person closes another person's live reply with "answered below".
    const to = new Set(mentions.map((m) => m.id));
    const answered = quoted
      ? [
          ...this.store.moveInbound([quoted.id], "reply"),
          ...this.store.moveInbound(
            request.quotedOnly
              ? []
              : this.store
                  // Before it in the order stored: one in the same millisecond still came first.
                  .chatMessages(chatId, 200, quoted.id)
                  .filter(
                    (m) =>
                      m.direction === "in" &&
                      m.senderId !== null &&
                      m.senderId === quoted.senderId &&
                      // A message one line works on is that line's to answer, not another session's.
                      (m.lineTaskId ?? null) === (request.lineTaskId ?? null) &&
                      !this.queued(agentId, m.id),
                  )
                  .map((m) => m.id),
            "send",
          ),
        ]
      : this.store.moveInbound(
          this.store
            .chatMessages(chatId, 200)
            .filter((m) => m.direction === "in" && !this.queued(agentId, m.id))
            .filter((m) => to.size === 0 || (m.senderId !== null && to.has(m.senderId)))
            .map((m) => m.id),
          "send",
        );
    for (const id of answered) this.replies?.settle(id, "answered");
    // A quoted reply that skipped the live reply (e.g. to open a thread) may still have an open
    // live entry even when the message was already marked replied; settle is idempotent.
    if (quoted) this.replies?.settle(quoted.id, "answered");
  }
}

function failureNext(code: string, what: "message" | "file"): string {
  switch (code) {
    case "rate_limited":
      return "the chat app is rate limiting; wait a minute before sending again";
    case "forbidden":
      return what === "file"
        ? "the bot lacks permission to share files here, or the workspace blocks this kind of file"
        : "the bot may have been removed from this chat or lacks permission to post";
    case "too_large":
      return "the file is too large for this chat app; send a smaller file or a link";
    case "chat_gone":
      return "this chat no longer exists for the bot";
    default:
      return what === "file" ? "the chat app refused it" : "the message was not sent; try again shortly";
  }
}

/** Group-wide mentions that name no one person. */
const EVERYONE = new Set(["all", "everyone", "here", "channel", "所有人", "全体成员"]);

/**
 * Which `@name`s in the text are people on this bot. A name two people share goes to the one who
 * spoke in this chat; if that does not settle it, it stays plain text rather than wake the wrong one.
 * The person's name, the name given to them and the chat app's own name all count, since the agent
 * sees the first in message headers and the last where others mention them.
 */
export function resolveMentions(
  text: string,
  candidates: readonly (Contact & { spoke: boolean })[],
): { mentions: Mention[]; mentioned: { contact: string; name: string }[]; unmatched: string[] } {
  const byName = new Map<string, Map<string, Contact & { spoke: boolean }>>();
  for (const contact of candidates) {
    for (const raw of [contact.personName, contact.alias, contact.name]) {
      const name = raw?.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      const holders = byName.get(key) ?? new Map();
      holders.set(contact.platformId, contact);
      byName.set(key, holders);
    }
  }
  const options: (Mention & { contact: string })[] = [];
  for (const [key, holders] of byName) {
    let who = [...holders.values()];
    if (who.length > 1) who = who.filter((c) => c.spoke);
    const one = who.length === 1 ? who[0] : undefined;
    if (!one) continue;
    const name = [one.personName, one.alias, one.name].map((n) => n?.trim()).find((n) => n?.toLowerCase() === key);
    if (name) options.push({ id: one.platformId, name, contact: one.id });
  }
  const spots = mentionSpots(text, options);
  const mentions = new Map<string, Mention>();
  const mentioned = new Map<string, { contact: string; name: string }>();
  for (const { mention } of spots) {
    const option = mention as Mention & { contact: string };
    mentions.set(`${option.id}\n${option.name}`, { id: option.id, name: option.name });
    if (!mentioned.has(option.contact)) mentioned.set(option.contact, { contact: option.contact, name: option.name });
  }
  // What else looks like a mention, so the agent knows it reached no one.
  const unmatched = new Set<string>();
  const taken = (i: number) => spots.some((s) => i >= s.start && i < s.end);
  const code = codeRanges(text);
  for (const m of text.matchAll(/(^|[^A-Za-z0-9._%+-])@([^\s@,，。、!！?？:：;；()（）[\]{}<>"'`]{1,32})/g)) {
    const at = m.index + (m[1] as string).length;
    const word = m[2] as string;
    if (taken(at) || EVERYONE.has(word.toLowerCase()) || code.some(([from, to]) => at >= from && at < to)) continue;
    unmatched.add(`@${word}`);
  }
  return {
    mentions: [...mentions.values()],
    mentioned: [...mentioned.values()],
    unmatched: [...unmatched].slice(0, 5),
  };
}

/** Split on paragraph, then line, then hard boundaries so each piece fits. */
export function split(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"));
    const at = cut > max * 0.5 ? cut : max;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/** A file the agent sends, as kept with its message: its path, name and size. */
function sentFile(path: string): { ref: string; name: string; size?: number } {
  let size: number | undefined;
  try {
    size = statSync(path).size;
  } catch {}
  return { ref: path, name: basename(path), ...(size !== undefined ? { size } : {}) };
}

/** All the messages a send became, the main one included. */
function sentIds(result: SendResult): readonly string[] {
  return result.kind === "sent" ? [result.platformId, ...(result.platformIds ?? [])] : [];
}

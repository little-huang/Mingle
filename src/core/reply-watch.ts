/**
 * Multi-task-line reply watch matching and work-hours follow-up scheduler for Mingle Ding.
 *
 * One active watch per (agent, chat, target person) tracks N concurrent task items (`items[]`),
 * matches inbound replies in 3 levels (exact quote -> single active item -> keyword overlap),
 * and schedules gentle work-hours follow-ups / owner escalation without external cron jobs.
 */

import type { ReplyWatch, ReplyWatchItem, Store } from "../store/store.ts";
import { shouldChaseReplyWatch } from "./ding-rules.ts";

export type ReplyWatchMatch =
  | { readonly kind: "none" }
  | { readonly kind: "matched"; readonly item: ReplyWatchItem; readonly by: "quote" | "single" | "keyword" }
  | { readonly kind: "ambiguous"; readonly activeItems: readonly ReplyWatchItem[] };

const LATIN_TOKEN = /[a-z0-9][a-z0-9_-]{1,}/gi;
const CJK_RUN = /[\u4e00-\u9fff]{2,}/g;

/** Extract normalized Latin/number tokens and CJK 2-char bigrams for lightweight multi-item matching. */
function extractTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(LATIN_TOKEN)) {
    tokens.add(m[0]);
  }
  for (const m of text.matchAll(CJK_RUN)) {
    const run = m[0];
    if (run.length <= 4) tokens.add(run);
    for (let i = 0; i <= run.length - 2; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

/**
 * Match an inbound reply against a watch's active (`watching`) items in 3 deterministic levels:
 * 1. Exact quote match against any item's `sentMessageIds`.
 * 2. Single active item -> automatic match.
 * 3. Multi-item keyword overlap -> unique top scorer (skipped for ack-only pings).
 * Otherwise returns `ambiguous` so we never falsely close the wrong concurrent task.
 */
export function matchReplyWatchInbound(
  watch: ReplyWatch,
  input: {
    readonly quotedIds: readonly (string | null | undefined)[];
    readonly quotedDirection?: "in" | "out" | null;
    readonly text: string;
    readonly ackOnly: boolean;
    readonly sentAt?: number;
  },
): ReplyWatchMatch {
  // Explicitly quoting another human's message is a side conversation, not a reply to our watch.
  if (input.quotedDirection === "in") return { kind: "none" };

  const active = watch.items.filter(
    (item) => item.status === "watching" && (input.sentAt === undefined || input.sentAt >= item.createdAt),
  );
  if (active.length === 0) return { kind: "none" };

  // Level 1: exact quote-reply match against sent message IDs (internal or platform ID).
  const quotedSet = new Set(input.quotedIds.filter((id): id is string => typeof id === "string" && id.trim() !== ""));
  if (quotedSet.size > 0) {
    const quoteHits = active.filter((item) => item.sentMessageIds.some((id) => quotedSet.has(id)));
    if (quoteHits.length === 1) {
      return { kind: "matched", item: quoteHits[0] as ReplyWatchItem, by: "quote" };
    }
  }

  // Level 2: only one active item is being watched for this person in this chat.
  if (active.length === 1) {
    return { kind: "matched", item: active[0] as ReplyWatchItem, by: "single" };
  }

  // Level 3: multi-item keyword overlap (only for substantive text, never for bare acks like "好的").
  if (!input.ackOnly && input.text.trim()) {
    const replyTokens = extractTokens(input.text);
    if (replyTokens.size > 0) {
      let bestItem: ReplyWatchItem | undefined;
      let bestScore = 0;
      let secondScore = 0;
      for (const item of active) {
        const itemTokens = extractTokens(item.summary);
        let score = 0;
        for (const token of replyTokens) {
          if (itemTokens.has(token)) score += token.length >= 3 ? 2 : 1;
        }
        if (score > bestScore) {
          secondScore = bestScore;
          bestScore = score;
          bestItem = item;
        } else if (score > secondScore) {
          secondScore = score;
        }
      }
      if (bestItem && bestScore >= 2 && bestScore > secondScore) {
        return { kind: "matched", item: bestItem, by: "keyword" };
      }
    }
  }

  return { kind: "ambiguous", activeItems: active };
}

export function formatAmbiguousWatchHint(
  watch: ReplyWatch,
  activeItems: readonly ReplyWatchItem[],
  senderName: string,
  replyPreview: string,
): string {
  const chatLabel = watch.chatName ? `「${watch.chatName}」(${watch.chatId})` : watch.chatId;
  const lines = activeItems.map((item, idx) => {
    const lineTag = item.lineTaskId ? ` [子任务 ${item.lineTaskId}]` : "";
    return `${idx + 1}. ${item.summary}${lineTag}（itemId=${item.id}）`;
  });
  return [
    `[mingle-reply-watch] ${senderName} 在 ${chatLabel} 回复了消息：“${replyPreview.slice(0, 80)}”`,
    `该联系人当前同时挂着 ${activeItems.length} 个等待回复的事项，无法自动判断归属，已暂保留全部监听：`,
    ...lines,
    `请根据上下文判断归属：若命中某个子任务线请继续推进并把对应事项标为完结，若不清楚请向主人确认。`,
  ].join("\n");
}

export interface ReplyWatchSchedulerDeps {
  readonly store: Store;
  readonly isPaused: (agentId: string) => boolean;
  readonly wakeAgent: (agentId: string, body: string) => void;
  readonly now?: () => number;
  readonly minIntervalMs?: number;
  readonly log?: (line: string) => void;
}

const DEFAULT_INTERVAL_MS = 60_000;
const DISABLED_RECHECK_MS = 30 * 60_000;

export class ReplyWatchScheduler {
  private readonly store: Store;
  private readonly isPaused: (agentId: string) => boolean;
  private readonly wakeAgent: (agentId: string, body: string) => void;
  private readonly now: () => number;
  private readonly minIntervalMs: number;
  private readonly log: (line: string) => void;
  private lastTickAt = 0;

  constructor(deps: ReplyWatchSchedulerDeps) {
    this.store = deps.store;
    this.isPaused = deps.isPaused;
    this.wakeAgent = deps.wakeAgent;
    this.now = deps.now ?? Date.now;
    this.minIntervalMs = deps.minIntervalMs ?? DEFAULT_INTERVAL_MS;
    this.log = deps.log ?? (() => {});
  }

  /** Run one throttled pass over all due reply watches. Safe inside Mingle's periodic timer. */
  tick(): void {
    const nowMs = this.now();
    if (nowMs - this.lastTickAt < this.minIntervalMs) return;
    this.lastTickAt = nowMs;

    const due = this.store.dueReplyWatches(nowMs);
    for (const watch of due) {
      try {
        this.processWatch(watch, nowMs);
      } catch (error) {
        this.log(`reply-watch ${watch.id} check failed: ${(error as Error).message}`);
      }
    }
  }

  private processWatch(watch: ReplyWatch, nowMs: number): void {
    if (this.isPaused(watch.agentId)) return;
    const { config: dingCfg, explicit: hasDingCfg } = this.store.dingConfig(watch.agentId);
    if (!dingCfg.replyWatch.enabled) {
      this.store.updateReplyWatch(watch.id, { nextCheckAt: nowMs + DISABLED_RECHECK_MS });
      return;
    }

    const chat = this.store.agentChat(watch.agentId, watch.chatId);
    const connection = chat ? this.store.connection(chat.connectionId) : undefined;
    const isPersonal = (connection?.platform as string) === "dingtalk-personal";
    const explicitPolicy = this.store.chatOutboundPolicy(watch.chatId);
    const effectivePolicy =
      explicitPolicy ??
      (chat && (isPersonal || hasDingCfg)
        ? chat.kind === "dm"
          ? dingCfg.outbound.defaultNewDmMode
          : dingCfg.outbound.defaultNewGroupMode
        : "auto");
    if (effectivePolicy === "nosend" || effectivePolicy === "exclude") {
      this.store.updateReplyWatch(watch.id, { status: "cancelled", lastActivityAt: nowMs });
      return;
    }

    const activeItems = watch.items.filter((item) => item.status === "watching");
    if (activeItems.length === 0) {
      this.store.updateReplyWatch(watch.id, { status: "completed", lastActivityAt: nowMs });
      return;
    }

    const backoff = dingCfg.replyWatch.backoffMinutes;
    const action = shouldChaseReplyWatch({
      urgency: watch.urgency,
      chaseCount: watch.chaseCount,
      maxChases: watch.maxChases,
      lastActivityAt: watch.lastActivityAt,
      nowMs,
      workDays: dingCfg.listen.workDays,
      workWindows: dingCfg.listen.workWindows,
    });

    if (action === "none") {
      const idx = Math.min(watch.backoffIndex, Math.max(0, backoff.length - 1));
      const delayMin = backoff[idx] ?? 15;
      const nextIdx = Math.min(watch.backoffIndex + 1, Math.max(0, backoff.length - 1));
      this.store.updateReplyWatch(watch.id, {
        backoffIndex: nextIdx,
        nextCheckAt: nowMs + delayMin * 60_000,
      });
      return;
    }

    const chatLabel = watch.chatName ? `「${watch.chatName}」(${watch.chatId})` : watch.chatId;
    const targetLabel = watch.targetName || watch.targetPlatformId || "对方";
    const itemLines = activeItems.map((item, idx) => {
      const lineTag = item.lineTaskId ? ` [子任务 ${item.lineTaskId}]` : "";
      return `${idx + 1}. ${item.summary}${lineTag}`;
    });

    if (action === "chase") {
      const nextCount = watch.chaseCount + 1;
      const firstDelayMin = backoff[0] ?? 5;
      this.store.updateReplyWatch(watch.id, {
        chaseCount: nextCount,
        backoffIndex: 0,
        lastActivityAt: nowMs,
        nextCheckAt: nowMs + firstDelayMin * 60_000,
      });
      this.wakeAgent(
        watch.agentId,
        [
          `[mingle-reply-watch] 等待 ${targetLabel} 在 ${chatLabel} 回复已超过工作时段阈值（第 ${nextCount}/${watch.maxChases} 次催问）：`,
          ...itemLines,
          `请先核查该会话最近是否有新回复；若仍未回复，请发一条简短、礼貌的跟进消息提醒对方（通过 mingle send 发送，会自动遵守草稿与安全拦截规则）。`,
        ].join("\n"),
      );
      this.log(`reply-watch: nudged chase ${nextCount}/${watch.maxChases} for ${watch.id} (${watch.chatId})`);
      return;
    }

    // action === "escalate"
    this.store.updateReplyWatch(watch.id, {
      status: "chased_max",
      lastActivityAt: nowMs,
    });
    this.wakeAgent(
      watch.agentId,
      [
        `[mingle-reply-watch] ${targetLabel} 在 ${chatLabel} 已完成 ${watch.chaseCount} 次温和催问仍未回复，已自动停止继续催问：`,
        ...itemLines,
        `请在本地控制台私聊向主人同步上述未回复事项，不要再往原群/私聊重复催促。`,
      ].join("\n"),
    );
    this.log(`reply-watch: escalated ${watch.id} after ${watch.chaseCount} chases`);
  }
}

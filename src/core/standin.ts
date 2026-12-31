/**
 * Handling what @-mentions the owner in a group (docs/spec.md 4.2 "替我处理"): when a group message
 * is for the owner, when the owner answering it themselves calls it off, and how the agent handles
 * it once the wait is over. Pure: the schedule itself is in the store, the timer in `Mingle`.
 *
 *   asked ──(owner answers it, or speaks at all on the short wait)──▶ called off
 *   asked ──(owner speaks there, not to it, on a long wait)──▶ missed ──▶ due: ask the owner only
 *   asked ──(due)──▶ handed to the agent as the group set it (ask first / answer if sure)
 *   asked ──(turned off, agent paused, bot removed, older than a day when due)──▶ dropped
 */
import type { StandIn, StandInMode } from "../store/store.ts";

/** The waits the owner picks from: a moment, a meeting, a long stretch away. */
export const STAND_IN_WAITS = [15_000, 600_000, 7_200_000] as const;
export const STAND_IN_DEFAULT: StandIn = { on: false, waitMs: 15_000, mode: "ask" };
/** A mention older than this when it comes due (asleep, paused) is too stale to act on. */
export const STAND_IN_FRESH_MS = 24 * 3_600_000;
/** Messages said since the mention that come with it, the newest. */
export const STAND_IN_FOLLOWING = 30;

/** On the short wait the owner is at hand: anything they say there means they are on it. */
export function shortWait(waitMs: number): boolean {
  return waitMs < 600_000;
}

export function validWait(waitMs: unknown): waitMs is number {
  return typeof waitMs === "number" && (STAND_IN_WAITS as readonly number[]).includes(waitMs);
}

export function validMode(mode: unknown): mode is StandInMode {
  return mode === "ask" || mode === "answer";
}

/**
 * Whether a group message is for the owner and none of the agent's business yet: it @-mentions the
 * owner by ID, or replies to something the owner said. Never the owner's own message, never one that
 * addresses the agent (that wakes it as usual), and a broadcast (@all, @here) names nobody by ID.
 */
export function forOwner(o: {
  ownerId: string | null;
  senderId: string;
  /** IDs the message @-mentions, as the platform reports them. */
  mentions: readonly string[];
  /** Who sent the message it replies to, when known. */
  quotedSender: string | null;
  addressed: boolean;
}): boolean {
  if (!o.ownerId || o.senderId === o.ownerId || o.addressed) return false;
  return o.mentions.includes(o.ownerId) || o.quotedSender === o.ownerId;
}

/**
 * The owner said something in a group where a mention of them waits. `cancel` when they are on it
 * (anything on the short wait; on a long one a reply to it, a word in its thread, or an @ of whoever
 * asked); `missed` when they spoke there about something else and likely did not see it.
 */
export function ownerSpoke(
  waiting: { readonly waitMs: number; readonly askerId: string; readonly messageId: string },
  said: {
    /** The message the owner's quotes. */
    readonly replyTo: string | null;
    /** The owner spoke in the thread the mention was said in, or opened under it. */
    readonly inItsThread: boolean;
    readonly mentions: readonly string[];
  },
): "cancel" | "missed" {
  if (shortWait(waiting.waitMs)) return "cancel";
  if (said.replyTo === waiting.messageId || said.inItsThread || said.mentions.includes(waiting.askerId))
    return "cancel";
  return "missed";
}

/**
 * Whether a thread hangs off a message: chat apps name a thread after the message it was opened under,
 * alone (Discord) or after the group's ID (Slack, Feishu).
 */
export function threadUnder(thread: string, groupPlatformId: string, messagePlatformId: string | null): boolean {
  if (!messagePlatformId) return false;
  return thread === messagePlatformId || thread === `${groupPlatformId}:${messagePlatformId}`;
}

/** How the mention is handled once due: a missed one only ever goes to the owner. */
export function standInMode(set: StandInMode, missed: boolean): StandInMode {
  return missed ? "ask" : set;
}

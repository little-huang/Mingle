/**
 * Pure outbound safety evaluator for Mingle Ding.
 *
 * All sends pass through this boundary before touching any IM adapter:
 * 1. Chat policy `nosend` / `exclude` blocks unconditionally.
 * 2. Any blacklisted person (in a DM or inside a group's live member roster) blocks
 *    unconditionally, even if the chat policy is `auto` or a human approves an older draft.
 * 3. When a blacklist is configured and a group's membership could not be verified, fail closed.
 * 4. Banned words in outbound text block unconditionally.
 * 5. Unresolved plain-text `@name` mentions in groups block when `blockPlainAt` is enabled.
 * 6. Chat policy `draft` queues the message for human approval unless explicitly approved.
 */

import type { ChatKind, Sender } from "../channels/channel.ts";
import { type DingRulesConfig, findBannedWords, type OutboundPolicyMode } from "./ding-rules.ts";

export interface BlockedSendContact {
  readonly id: string;
  readonly agentId: string;
  readonly platformId: string | null;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly reason: string | null;
  readonly createdAt: number;
}

export type OutboundBlockCode =
  | "blocked_by_policy"
  | "blocked_by_member"
  | "blocked_member_unverified"
  | "blocked_banned_word"
  | "blocked_plain_at";

export type OutboundDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "draft"; readonly reason: "chat_policy" }
  | {
      readonly kind: "block";
      readonly code: OutboundBlockCode;
      readonly detail: string;
      readonly matched?: readonly string[];
    };

export interface OutboundEvalInput {
  readonly chatKind: ChatKind;
  readonly chatName: string | null;
  readonly peerId: string | null;
  /** Additional known display names/aliases for a DM peer (from the contacts table). */
  readonly peerNames?: readonly string[] | undefined;
  readonly policy: OutboundPolicyMode;
  readonly text: string;
  readonly unmatchedMentions: readonly string[];
  readonly blockedContacts: readonly BlockedSendContact[];
  /** Live or recently cached chat members. Undefined when the lookup failed or was not available. */
  readonly members?: readonly Sender[] | undefined;
  readonly membersVerified: boolean;
  readonly config: DingRulesConfig;
  /** True only when an owner explicitly approved an existing draft. Hard blocks still apply. */
  readonly bypassDraft?: boolean;
  /** True for system notices: hard blocks still apply, but draft and plain-@ checks are skipped. */
  readonly isNotice?: boolean;
}

function blockedNameTerms(contact: BlockedSendContact): string[] {
  return [contact.name, ...contact.aliases].map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function matchesBlocked(
  target: { readonly id?: string | null; readonly name?: string | null },
  blocked: readonly BlockedSendContact[],
): BlockedSendContact | undefined {
  const id = target.id?.trim();
  const name = target.name?.trim().toLowerCase();
  for (const entry of blocked) {
    if (id && entry.platformId && entry.platformId.trim() === id) return entry;
    if (name) {
      const terms = blockedNameTerms(entry);
      if (terms.some((t) => name === t || name.includes(t))) return entry;
    }
  }
  return undefined;
}

/** Decide whether an outbound message may be sent, held as a draft, or hard-blocked. */
export function evaluateOutbound(input: OutboundEvalInput): OutboundDecision {
  if (input.policy === "nosend" || input.policy === "exclude") {
    return {
      kind: "block",
      code: "blocked_by_policy",
      detail: `this chat is set to ${input.policy}; outbound messages are blocked`,
    };
  }

  if (input.blockedContacts.length > 0) {
    if (input.chatKind === "dm") {
      const namesToCheck = [input.chatName, ...(input.peerNames ?? [])].filter(
        (n): n is string => typeof n === "string" && n.trim().length > 0,
      );
      const idHit = matchesBlocked({ id: input.peerId, name: null }, input.blockedContacts);
      const nameHit = namesToCheck
        .map((n) => matchesBlocked({ id: null, name: n }, input.blockedContacts))
        .find((h) => h !== undefined);
      const hit = idHit ?? nameHit;
      if (hit) {
        return {
          kind: "block",
          code: "blocked_by_member",
          detail: `direct chat target matches no-send contact "${hit.name}"`,
          matched: [hit.name],
        };
      }
    } else {
      const matchedNames = new Set<string>();
      for (const member of input.members ?? []) {
        const hit = matchesBlocked({ id: member.id, name: member.name }, input.blockedContacts);
        if (hit) matchedNames.add(hit.name);
      }
      if (matchedNames.size > 0) {
        const matched = [...matchedNames];
        return {
          kind: "block",
          code: "blocked_by_member",
          detail: `group contains no-send contact (${matched.join(", ")}); read-only enforced`,
          matched,
        };
      }
      if (!input.membersVerified && input.config.outbound.failClosedOnUnknownMembers) {
        return {
          kind: "block",
          code: "blocked_member_unverified",
          detail: "cannot verify group members against the no-send list; blocked (fail closed)",
        };
      }
    }
  }

  const bannedHits = findBannedWords(input.text, input.config.outbound.bannedWords);
  if (bannedHits.length > 0) {
    return {
      kind: "block",
      code: "blocked_banned_word",
      detail: `message contains blocked word(s): ${bannedHits.join(", ")}`,
      matched: bannedHits,
    };
  }

  if (
    !input.isNotice &&
    input.config.outbound.blockPlainAt &&
    input.chatKind !== "dm" &&
    input.unmatchedMentions.length > 0
  ) {
    return {
      kind: "block",
      code: "blocked_plain_at",
      detail: `plain-text mention(s) matched no group member (${input.unmatchedMentions.join(", ")}); use real member names or remove @`,
      matched: input.unmatchedMentions,
    };
  }

  if (!input.isNotice && !input.bypassDraft && input.policy === "draft") {
    return { kind: "draft", reason: "chat_policy" };
  }

  return { kind: "allow" };
}

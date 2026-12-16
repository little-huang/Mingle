import type { Store, Task } from "../store/store.ts";

/**
 * Built-in wrap-up and stalled-line watchdog for Mingle Ding.
 *
 * Replaces external launchd watchdog scripts (`mingle-wrapup-watch`) so every
 * installation gets two automatic self-healing checks out of the box:
 * 1. Wrap-up check: when all line tasks for a chat finished over `wrapupGraceMinutes`
 *    ago and the agent hasn't sent a message (or queued a draft) to that chat since,
 *    nudge the main session once to send a concise wrap-up summary.
 * 2. Stalled-line check: when an active `running` line has no live runtime turn in
 *    `Lines` for over 2 minutes, wake it cleanly so interrupted work never stays stuck.
 */

export interface DingWatchdogDeps {
  readonly store: Store;
  readonly isPaused: (agentId: string) => boolean;
  readonly isLineActive: (taskId: string) => boolean;
  readonly wakeLine: (taskId: string, prompt: string) => void;
  readonly wakeAgent: (agentId: string, prompt: string) => void;
  readonly now?: () => number;
  readonly minIntervalMs?: number;
  readonly stalledGraceMs?: number;
  readonly log?: (line: string) => void;
}

export interface WatchdogTickReport {
  readonly wrapupsNudged: number;
  readonly linesWoken: number;
}

const DEFAULT_MIN_INTERVAL_MS = 60_000;
const DEFAULT_STALLED_GRACE_MS = 2 * 60_000;
const LOOKBACK_MS = 24 * 60 * 60_000;
const MAX_SEEN_KEYS = 500;

export class DingWatchdog {
  private readonly deps: DingWatchdogDeps;
  private readonly now: () => number;
  private readonly minIntervalMs: number;
  private readonly stalledGraceMs: number;
  private readonly nudgedWrapups = new Set<string>();
  private readonly nudgedLines = new Set<string>();
  private lastRunAt = 0;

  constructor(deps: DingWatchdogDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.minIntervalMs = Math.max(0, deps.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS);
    this.stalledGraceMs = Math.max(0, deps.stalledGraceMs ?? DEFAULT_STALLED_GRACE_MS);
  }

  /** Run one watchdog pass (throttled to `minIntervalMs` unless `force` is true). */
  tick(force = false): WatchdogTickReport {
    const now = this.now();
    if (!force && this.minIntervalMs > 0 && now - this.lastRunAt < this.minIntervalMs) {
      return { wrapupsNudged: 0, linesWoken: 0 };
    }
    this.lastRunAt = now;

    let wrapupsNudged = 0;
    let linesWoken = 0;

    for (const agent of this.deps.store.agents()) {
      if (this.deps.isPaused(agent.id)) continue;
      const { config } = this.deps.store.dingConfig(agent.id);
      if (!config.watchdog.enabled) continue;

      wrapupsNudged += this.checkWrapups(agent.id, config.watchdog.wrapupGraceMinutes, now);
      linesWoken += this.checkStalledLines(agent.id, now);
    }

    return { wrapupsNudged, linesWoken };
  }

  private checkWrapups(agentId: string, graceMinutes: number, now: number): number {
    const graceMs = Math.max(1, graceMinutes) * 60_000;
    const recent = this.deps.store.lineTasks(agentId, now - LOOKBACK_MS);
    if (recent.length === 0) return 0;

    const byChat = new Map<string, Task[]>();
    for (const task of recent) {
      if (!task.fromChat) continue;
      const list = byChat.get(task.fromChat) ?? [];
      list.push(task);
      byChat.set(task.fromChat, list);
    }

    const allDrafts = this.deps.store.drafts(agentId);
    const { config: dingCfg, explicit: hasDingCfg } = this.deps.store.dingConfig(agentId);
    let nudged = 0;

    for (const [chatId, tasks] of byChat) {
      const chat = this.deps.store.agentChat(agentId, chatId);
      const connection = chat ? this.deps.store.connection(chat.connectionId) : undefined;
      const isPersonal = (connection?.platform as string) === "dingtalk-personal";
      const explicitPolicy = this.deps.store.chatOutboundPolicy(chatId);
      const effectivePolicy =
        explicitPolicy ??
        (chat && (isPersonal || hasDingCfg)
          ? chat.kind === "dm"
            ? dingCfg.outbound.defaultNewDmMode
            : dingCfg.outbound.defaultNewGroupMode
          : "auto");
      if (effectivePolicy === "exclude" || effectivePolicy === "nosend") continue;
      const hasOpen = tasks.some(
        (t) =>
          t.status === "todo" || t.status === "in_progress" || t.lineState === "queued" || t.lineState === "running",
      );
      if (hasOpen) continue;

      const done = tasks.filter((t) => t.status === "done");
      if (done.length === 0) continue;

      const latestDoneAt = Math.max(...done.map((t) => t.updatedAt));
      if (now - latestDoneAt < graceMs || now - latestDoneAt > LOOKBACK_MS) continue;

      const lastSpokeAt = this.deps.store.lastSpokeAt(chatId) ?? 0;
      if (lastSpokeAt >= latestDoneAt) continue;

      // Any draft created after completion (pending, sent, or explicitly discarded by the owner) counts as handled.
      const hasDraftSince = allDrafts.some((d) => d.chatId === chatId && d.createdAt >= latestDoneAt);
      if (hasDraftSince) continue;

      const dedupeKey = `${agentId}:${chatId}:${latestDoneAt}`;
      if (this.nudgedWrapups.has(dedupeKey) || this.deps.store.hasWatchdogNudge(agentId, dedupeKey)) continue;
      rememberBounded(this.nudgedWrapups, dedupeKey);
      this.deps.store.markWatchdogNudge(agentId, dedupeKey);

      const chatLabel = chat?.name ? `${chat.name} (${chatId})` : chatId;
      const titles = done
        .slice(-5)
        .map((t) => `- ${t.id} "${t.title}"${t.summary ? `: ${t.summary.slice(0, 120)}` : ""}`)
        .join("\n");
      const prompt = [
        `[mingle-watchdog] ${done.length} completed task line(s) for chat ${chatLabel} finished over ${graceMinutes} min ago, and no message has been sent to that chat since:`,
        titles,
        "Check whether the requester still needs a concise wrap-up reply in that chat. If already handled or no reply is needed, do not send a duplicate message.",
      ].join("\n");

      this.deps.wakeAgent(agentId, prompt);
      this.deps.log?.(`watchdog: nudged wrap-up for agent ${agentId} chat ${chatId} (${done.length} done task(s))`);
      nudged += 1;
    }

    return nudged;
  }

  private checkStalledLines(agentId: string, now: number): number {
    let woken = 0;
    for (const task of this.deps.store.activeLines(agentId)) {
      if (task.lineState !== "running") continue;
      if (this.deps.isLineActive(task.id)) continue;
      if (now - task.updatedAt < this.stalledGraceMs) continue;

      const dedupeKey = `${task.id}:${task.updatedAt}`;
      if (this.nudgedLines.has(dedupeKey)) continue;
      rememberBounded(this.nudgedLines, dedupeKey);

      this.deps.wakeLine(
        task.id,
        "[mingle-watchdog] This task line is marked running but has no active turn. Resume from where you left off and finish or report status.",
      );
      this.deps.log?.(`watchdog: woke stalled line ${task.id} ("${task.title}") for agent ${agentId}`);
      woken += 1;
    }
    return woken;
  }
}

function rememberBounded(set: Set<string>, key: string): void {
  if (set.size >= MAX_SEEN_KEYS) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
  set.add(key);
}

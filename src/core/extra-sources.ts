/**
 * Read-only DingTalk AI Minutes & assigned Todo patrol for Mingle Ding.
 *
 * Replaces external scheduled scripts with a built-in, deduplicated, zero-write
 * patrol driven by each agent's `extraSources.minutesIntervalMinutes` and
 * `extraSources.todoIntervalMinutes`.
 */

import { createDwsRunner, type DwsRunner } from "../channels/dingtalk-personal/dws-cli.ts";
import type { Store } from "../store/store.ts";
import { isWithinWorkHours } from "./ding-rules.ts";

export interface PatrolMinuteItem {
  readonly taskUuid: string;
  readonly title: string;
  readonly startTime: number | null;
  readonly url: string | null;
}

export interface PatrolTodoItem {
  readonly taskId: string;
  readonly subject: string;
  readonly dueTime: number | null;
  readonly priority: number | null;
}

export interface DingExtraSourcesDeps {
  readonly store: Store;
  readonly isPaused: (agentId: string) => boolean;
  readonly wakeAgent: (agentId: string, body: string) => void;
  readonly dws?: DwsRunner;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

const BASELINE_SENTINEL = "__baseline__";
const FIRST_RUN_MINUTES_LOOKBACK_MS = 2 * 3_600_000;
const DWS_PATROL_TIMEOUT_MS = 25_000;

/** Returns `null` on error/malformed payloads so callers fail closed instead of poisoning baseline dedup. */
export function parseDwsMinutes(payload: unknown): PatrolMinuteItem[] | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as { ok?: unknown; data?: unknown; minutes?: unknown };
  if (record.ok === false) return null;
  const data = record.data;
  const list =
    data && typeof data === "object" && Array.isArray((data as { minutes?: unknown }).minutes)
      ? (data as { minutes: unknown[] }).minutes
      : Array.isArray(record.minutes)
        ? record.minutes
        : null;
  if (!list) return null;
  const out: PatrolMinuteItem[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const taskUuid = typeof r.taskUuid === "string" ? r.taskUuid.trim() : "";
    if (!taskUuid) continue;
    const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : "未命名听记";
    const startTime = typeof r.startTime === "number" && Number.isFinite(r.startTime) ? r.startTime : null;
    const url = typeof r.url === "string" && r.url.trim() ? r.url.trim() : null;
    out.push({ taskUuid, title, startTime, url });
  }
  return out;
}

/** Returns `null` on error/malformed payloads so callers fail closed instead of poisoning baseline dedup. */
export function parseDwsTodos(payload: unknown): PatrolTodoItem[] | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as { ok?: unknown; data?: unknown; todos?: unknown };
  if (record.ok === false) return null;
  const data = record.data;
  const list =
    data && typeof data === "object" && Array.isArray((data as { todos?: unknown }).todos)
      ? (data as { todos: unknown[] }).todos
      : Array.isArray(record.todos)
        ? record.todos
        : null;
  if (!list) return null;
  const out: PatrolTodoItem[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const taskId = typeof r.taskId === "string" ? r.taskId.trim() : "";
    if (!taskId) continue;
    const subject = typeof r.subject === "string" && r.subject.trim() ? r.subject.trim() : "未命名待办";
    const dueTime = typeof r.dueTime === "number" && Number.isFinite(r.dueTime) ? r.dueTime : null;
    const priority = typeof r.priority === "number" && Number.isFinite(r.priority) ? r.priority : null;
    out.push({ taskId, subject, dueTime, priority });
  }
  return out;
}

function formatLocalTime(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export class DingExtraSources {
  private readonly store: Store;
  private readonly isPaused: (agentId: string) => boolean;
  private readonly wakeAgent: (agentId: string, body: string) => void;
  private readonly dws: DwsRunner;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly lastRunAt = new Map<string, number>();
  private readonly inFlight = new Set<string>();

  constructor(deps: DingExtraSourcesDeps) {
    this.store = deps.store;
    this.isPaused = deps.isPaused;
    this.wakeAgent = deps.wakeAgent;
    this.dws = deps.dws ?? createDwsRunner();
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  /** Trigger due read-only patrols without blocking Mingle's periodic timer. */
  tick(): Promise<void> {
    const nowMs = this.now();
    const jobs: Promise<void>[] = [];

    for (const agent of this.store.agents()) {
      if (this.isPaused(agent.id)) continue;
      const hasPersonal = this.store.connections(agent.id).some((c) => (c.platform as string) === "dingtalk-personal");
      if (!hasPersonal) continue;

      const { config } = this.store.dingConfig(agent.id);
      if (
        config.listen.workHoursOnly &&
        !isWithinWorkHours(new Date(nowMs), config.listen.workDays, config.listen.workWindows)
      ) {
        continue;
      }

      if (config.extraSources.minutesIntervalMinutes > 0) {
        jobs.push(this.maybeRun(agent.id, "minutes", config.extraSources.minutesIntervalMinutes * 60_000, nowMs));
      }
      if (config.extraSources.todoIntervalMinutes > 0) {
        jobs.push(this.maybeRun(agent.id, "todo", config.extraSources.todoIntervalMinutes * 60_000, nowMs));
      }
    }

    return Promise.all(jobs).then(() => {});
  }

  private async maybeRun(
    agentId: string,
    source: "minutes" | "todo",
    intervalMs: number,
    nowMs: number,
  ): Promise<void> {
    const key = `${agentId}:${source}`;
    if (this.inFlight.has(key)) return;
    const prev = this.lastRunAt.get(key) ?? 0;
    if (prev > 0 && nowMs - prev < intervalMs) return;

    this.inFlight.add(key);
    this.lastRunAt.set(key, nowMs);
    try {
      const bin = await this.dws.findBinary();
      if (!bin) return;
      if (source === "minutes") await this.patrolMinutes(agentId, nowMs);
      else await this.patrolTodos(agentId);
    } catch (error) {
      this.log(`extra-sources ${source} patrol failed for ${agentId}: ${(error as Error).message}`);
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async patrolMinutes(agentId: string, nowMs: number): Promise<void> {
    const payload = await this.dws.execJson(["minutes", "+list-all", "--format", "json"], {
      timeoutMs: DWS_PATROL_TIMEOUT_MS,
    });
    const items = parseDwsMinutes(payload);
    if (!items) {
      this.log(`extra-sources minutes patrol returned unexpected payload for ${agentId}; skipping baseline update`);
      return;
    }
    const seen = this.store.patrolSeenIds(agentId, "minutes");
    const hasBaseline = seen.has(BASELINE_SENTINEL);

    const fresh = hasBaseline
      ? items.filter((item) => !seen.has(item.taskUuid))
      : items.filter((item) => item.startTime !== null && item.startTime >= nowMs - FIRST_RUN_MINUTES_LOOKBACK_MS);

    this.store.markPatrolSeen(agentId, "minutes", [BASELINE_SENTINEL, ...items.map((i) => i.taskUuid)]);
    if (fresh.length === 0) return;

    const lines = fresh.slice(0, 10).map((item, idx) => {
      const timeTag = item.startTime ? `（${formatLocalTime(item.startTime)}）` : "";
      const link = item.url ? ` ${item.url}` : "";
      return `${idx + 1}. ${item.title}${timeTag} [taskUuid=${item.taskUuid}]${link}`;
    });
    this.wakeAgent(
      agentId,
      [
        `[mingle-patrol] 钉钉 AI 听记发现 ${fresh.length} 条新录音/纪要（只读巡检）：`,
        ...lines,
        `如需提炼行动项或决议，请用 dws minutes +detail --id <taskUuid> --artifacts basic,summary,keywords --format json 读取并在本地控制台向主人同步，不要未经确认向群聊外发。`,
      ].join("\n"),
    );
    this.log(`extra-sources: reported ${fresh.length} new AI minute(s) to ${agentId}`);
  }

  private async patrolTodos(agentId: string): Promise<void> {
    const payload = await this.dws.execJson(
      ["todo", "+get-my-tasks", "--all", "--status", "false", "--format", "json"],
      {
        timeoutMs: DWS_PATROL_TIMEOUT_MS,
      },
    );
    const items = parseDwsTodos(payload);
    if (!items) {
      this.log(`extra-sources todo patrol returned unexpected payload for ${agentId}; skipping baseline update`);
      return;
    }
    const seen = this.store.patrolSeenIds(agentId, "todo");
    const hasBaseline = seen.has(BASELINE_SENTINEL);

    this.store.markPatrolSeen(agentId, "todo", [BASELINE_SENTINEL, ...items.map((i) => i.taskId)]);
    if (!hasBaseline) return;

    const fresh = items.filter((item) => !seen.has(item.taskId));
    if (fresh.length === 0) return;

    const lines = fresh.slice(0, 10).map((item, idx) => {
      const due = item.dueTime ? `（截止 ${formatLocalTime(item.dueTime)}）` : "";
      return `${idx + 1}. ${item.subject}${due} [taskId=${item.taskId}]`;
    });
    this.wakeAgent(
      agentId,
      [
        `[mingle-patrol] 钉钉待办发现 ${fresh.length} 条指派给你的新未完成待办（只读巡检）：`,
        ...lines,
        `请在本地控制台向主人简明汇总，并按优先级给出处理建议，不要未经确认直接修改待办或向群聊外发。`,
      ].join("\n"),
    );
    this.log(`extra-sources: reported ${fresh.length} new todo(s) to ${agentId}`);
  }
}

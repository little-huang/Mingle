import type { Activity, Reminder, Task } from "./api.ts";
import type { MessageKey, Translate } from "./i18n.ts";

/** Failed checks in a row before a reminder shows it as failing, as many as it takes to tell the agent (docs/spec.md 4.6). */
export const CHECK_FAILING = 3;

export type WorkDot = "connected" | "working" | "reconnecting" | "error" | "offline";

export interface WorkStatus {
  dot: WorkDot;
  labelKey: MessageKey;
}

/** What status dot a task row shows beside its title. */
export function taskStatus(task: Pick<Task, "status" | "line">): WorkStatus {
  if (task.line) {
    switch (task.line) {
      case "running":
        return { dot: "working", labelKey: "line.now" };
      case "waiting":
        return { dot: "reconnecting", labelKey: "line.waiting" };
      case "paused":
        return { dot: "offline", labelKey: "line.paused" };
      case "done":
        return { dot: "connected", labelKey: "line.done" };
      case "error":
        return { dot: "error", labelKey: "line.error" };
      case "queued":
        return { dot: "offline", labelKey: "line.queued" };
      case "stopped":
        return { dot: "offline", labelKey: "line.stopped" };
    }
  }
  if (task.status === "in_progress") return { dot: "connected", labelKey: "task.in_progress" };
  if (task.status === "done") return { dot: "connected", labelKey: "task.done" };
  return { dot: "offline", labelKey: "task.todo" };
}

export interface ReminderStatus extends WorkStatus {
  /** Severity of the latest check failure, when any. */
  problem: "failing" | "warning" | null;
}

/** What status dot and failure severity a reminder row shows. */
export function reminderStatus(reminder: Pick<Reminder, "lastFiredAt" | "check">): ReminderStatus {
  const check = reminder.check;
  if (check) {
    if (check.failures >= CHECK_FAILING) {
      return { dot: "error", labelKey: "agent.reminderCheckFailing", problem: "failing" };
    }
    if (check.failures > 0) {
      return { dot: "reconnecting", labelKey: "agent.reminderCheckWarning", problem: "warning" };
    }
    if (check.lastCheckedAt != null) {
      return { dot: "connected", labelKey: "agent.reminderCheckOk", problem: null };
    }
    return { dot: "offline", labelKey: "agent.reminderCheckPending", problem: null };
  }
  if (reminder.lastFiredAt != null) {
    return { dot: "connected", labelKey: "agent.reminderActive", problem: null };
  }
  return { dot: "offline", labelKey: "agent.reminderScheduled", problem: null };
}

/**
 * Known fixed failure reasons from src/core/check.ts (`outcome`), translated into the UI language;
 * anything unrecognized (e.g. from an older host) shows verbatim.
 */
export function checkErrorText(t: Translate, error: string | null | undefined): string | null {
  const text = error?.trim();
  if (!text) return null;
  const timeout = /^timed out after (\d+)s$/.exec(text);
  if (timeout?.[1]) return t("agent.reminderCheckErrTimeout", { seconds: timeout[1] });
  if (text === "printed more than 1 MiB") return t("agent.reminderCheckErrTooLarge");
  if (text === "was cancelled") return t("agent.reminderCheckErrCancelled");
  if (text === "could not run") return t("agent.reminderCheckErrSpawn");
  const exit = /^exited with (-?\d+)$/.exec(text);
  if (exit?.[1]) return t("agent.reminderCheckErrExit", { code: exit[1] });
  return text;
}

/** One-line failure summary shown directly under a failing check reminder's command. */
export function checkFailureSummary(t: Translate, failures: number, error: string | null | undefined): string | null {
  if (failures <= 0) return null;
  const reason = checkErrorText(t, error);
  if (failures === 1) {
    return reason ? t("agent.reminderCheckFailedOnceReason", { reason }) : t("agent.reminderCheckFailedOnce");
  }
  const count = String(failures);
  return reason
    ? t("agent.reminderCheckFailedManyReason", { count, reason })
    : t("agent.reminderCheckFailedMany", { count });
}

/** How long something has been under way, in minutes or hours. */
export function since(ms: number, t: Translate, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((now - ms) / 60_000));
  return minutes < 60
    ? t("line.minutes", { count: String(minutes) })
    : t("line.hours", { count: String(Math.round(minutes / 60)) });
}

/** Where a line's task stands, in words: "In progress · 12 min", "Queued", "Done". */
export function lineLabel(task: Pick<Task, "line" | "createdAt">, t: Translate): string {
  const state = task.line ?? "waiting";
  return state === "running" ? t("line.running", { time: since(task.createdAt, t) }) : t(`line.${state}` as MessageKey);
}

/** The status tag's look for a line's state: red when it broke, green when delivered, quiet otherwise. */
export function lineTagClass(state: Task["line"]): string {
  if (state === "error") return "border border-red-line bg-red-tint text-red";
  if (state === "done") return "border border-line2 text-green";
  return "bg-bg3 text-ink2";
}

/** Tool names harnesses report, by what they do; anything else keeps its own name. */
const TOOLS: readonly [RegExp, MessageKey][] = [
  [/^(bash|shell|exec(_command)?|command|run_?command|terminal|local_shell)$/i, "tool.command"],
  [/^(read(_?file)?|view|cat|notebook_?read)$/i, "tool.read"],
  [/^(edit|multi_?edit|apply_?patch|str_replace(_editor)?|notebook_?edit|update_?file)$/i, "tool.edit"],
  [/^(write(_?file)?|create(_?file)?)$/i, "tool.write"],
  [/^(web_?search|search_?web|google_?search)$/i, "tool.search"],
  [/^(web_?fetch|fetch(_?url)?|read_?url|browse)$/i, "tool.fetch"],
  [/^(grep|glob|ls|list(_?dir(ectory)?)?|find(_?files)?|search(_?files)?|codebase_?search)$/i, "tool.find"],
  [/^(todo_?write|update_?plan|plan)$/i, "tool.plan"],
  [/^(task|agent|spawn_?agent|delegate)$/i, "tool.delegate"],
];

/** The CLI an agent talks through, as a step names it: shown as plain `mingle`. */
const MINGLE_CLI = /^"?\$\{?MINGLE_CLI\}?"?\s+/;

/**
 * A step as the task page shows it (docs/spec.md 4.13 "任务详情"): a plain label for what kind of
 * thing it did, and what it did it to. A command that talks in the chat reads as a message.
 */
export function stepLabel(step: { tool: string; detail: string }, t: Translate): { label: string; detail: string } {
  if (MINGLE_CLI.test(step.detail)) {
    const rest = step.detail.replace(MINGLE_CLI, "");
    return { label: t(/^message (reply|send)\b/.test(rest) ? "tool.say" : "tool.command"), detail: `mingle ${rest}` };
  }
  const key = TOOLS.find(([pattern]) => pattern.test(step.tool))?.[1];
  return { label: key ? t(key) : step.tool, detail: step.detail };
}

/** Who said a message, for the console: their name, "You" for the only owner, or their contact ID. */
export function personLabel(t: Translate, m: Activity | undefined): string {
  if (!m) return "";
  return (
    m.sender ??
    (m.senderIsOnlyOwner
      ? t("activity.you")
      : m.contactId
        ? t("activity.unnamed", { id: m.contactId })
        : t("activity.someone"))
  );
}

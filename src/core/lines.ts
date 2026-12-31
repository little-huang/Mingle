import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  type Failure,
  failureOf,
  type Harness,
  type HarnessSession,
  isTransientErrorReason,
  type TurnEnd,
} from "../harness/harness.ts";
import type { Agent, Store, Task } from "../store/store.ts";
import { actionDetail, fullReason } from "./cold.ts";
import { type ToolSubject, toolSubject } from "./live.ts";

/**
 * Several things at once (docs/spec.md 4.13). An agent's main session talks with people; work that
 * takes a while goes to a line: a session of the agent's own for that one task, beside the main
 * one. A line is the same agent, so it answers in the chat as the agent, about its task only.
 *
 * Sessions open for a turn and close when it ends: an idle line costs nothing, and the next
 * follow-up resumes the same conversation, or starts a new one with the brief when it cannot.
 */

/**
 * Lines of one agent working at the same time unless the owner (or the agent) set another number;
 * more wait their turn. A busy assistant runs a dozen or two long jobs at once.
 */
export const MAX_LINES = 32;
/** The range `max_lines` may be set to. */
export const MAX_LINES_RANGE = { min: 1, max: 128 } as const;

export interface LineDeps {
  readonly store: Store;
  readonly harness: Harness;
  /** Where the line works: its own directory, outside the agent's home. */
  readonly dir: (agent: Agent, task: Task) => string;
  /** The guide the line's session opens with. */
  readonly manual: (agent: Agent, task: Task) => string;
  /** Mingle's variables for this line: its own token, scoped to the task. */
  readonly env: (agent: Agent, task: Task) => Record<string, string>;
  /** Global defaults passed below agent variables (e.g. network proxy). */
  readonly baseEnv?: () => Readonly<Record<string, string>>;
  /** The variables the owner set for the agent. */
  readonly agentEnv: (agentId: string) => Promise<Record<string, string>> | undefined;
  /** Told with the agent's next input: no turn of its own (like the owner's notes). */
  readonly note: (agentId: string, body: string) => void;
  /**
   * Follow-ups handed to the line and not answered yet. Kept in the store, so what was handed over
   * before a restart (or while the line waited for a free slot) still reaches it.
   */
  readonly unanswered: (task: Task) => { id: string; input: string }[];
  /**
   * The message the work is for, with what was said before it in that chat: the brief is written by
   * the main session, and the line should not have to go and find the conversation it came from.
   */
  readonly source?: (task: Task) => string;
  /**
   * The latest of what was said in the line's thread, for a line whose conversation could not be
   * resumed: the thread is the work's record, beyond the brief and the last summary.
   */
  readonly thread?: (task: Task) => string;
  readonly paused: (agentId: string) => boolean;
  /**
   * A step the line finished (a tool call), already in one line and with secrets taken out: kept
   * with the task for the console (docs/spec.md 4.13 "任务详情"). Default: the store.
   */
  readonly onAction?: (taskId: string, action: { at: number; tool: string; detail: string }) => void;
  /**
   * Progress inside a line's turn, for live replies opened for its work: a tool call's name and what
   * it works on, with the line's secrets already taken out.
   */
  readonly onActivity?: (taskId: string, kind: "thinking" | "tool", detail?: string, subject?: ToolSubject) => void;
  /** A tool call got its input late (`input`) or finished (`end`), for live replies. */
  readonly onStep?: (taskId: string, phase: "input" | "end", tool: string, subject?: ToolSubject) => void;
  /** A line finished, failed, or was stopped: settle any live replies still open for it. */
  readonly onSettled?: (taskId: string, outcome: "unanswered" | "failed" | "stopped") => void;
  readonly log?: (line: string) => void;
  /**
   * How long a line whose background work ended waits for the turn the harness begins on its own
   * before it closes the session. Default `SETTLE_MS`.
   */
  readonly settleMs?: number;
  /** Maximum lines running at once for one agent. Default `MAX_LINES`. */
  readonly maxLines?: number;
  /** Backoff schedule (ms) for auto-retrying transient proxy/location/network failures on a line. */
  readonly transientRetryMs?: readonly number[];
}

/**
 * A turn ended while commands the line started in the background still run (Claude Code refuses a
 * long foreground `sleep` and the model backgrounds it): the session stays open, or closing it would
 * kill them and the line would never answer. When they end, the harness begins a turn of its own;
 * if none begins within this long, the line closes as after any turn.
 */
export const SETTLE_MS = 15_000;

/** Progressive backoff schedule for transient line failures: 5 retries across ~18.5m (15s -> 45s -> 2m -> 5m -> 10m). */
export const LINE_TRANSIENT_RETRY_MS: readonly number[] = [15_000, 45_000, 120_000, 300_000, 600_000];
/** Rolling window (45m) for counting transient line retries so long-running lines recover their budget over time. */
export const LINE_RETRY_WINDOW_MS = 45 * 60_000;
const LINE_NON_RETRYABLE: ReadonlySet<Failure> = new Set([
  "auth",
  "billing",
  "quota",
  "invalid_request",
  "input_too_large",
  "not_installed",
  "model_refused",
]);

/**
 * How many times a line that ends its turn with its task still open, without `task done` or `task
 * wait`, is told to carry on before it rests (docs/spec.md 4.13 "等回复与已暂停"). Models used to the
 * main session's "say On it, then end your turn" do that here too, and nothing would wake the line
 * again. Once per input it was handed; a second time only when the turn after the first nudge did
 * real work (a tool call) and still stopped short. Never more, so a line that will not finish does
 * not spend its owner's quota in a loop: it rests as paused, and the console offers to continue it.
 */
export const LINE_NUDGES = 2;

/** What a line that stopped short is told (docs/spec.md 4.13). */
export function lineNudge(taskId: string): string {
  return `[mingle] Your turn ended, but task ${taskId} is still in progress and you did not run "task done" or "task wait". Saying "On it" and ending your turn stops this session: nobody wakes you again. Carry on with the work now, until you finish with "$MINGLE_CLI" task done ${taskId}. If you really cannot go on until someone answers a question you already asked in the chat, run "$MINGLE_CLI" task wait "<who you are waiting for, and for what>" and end your turn.`;
}

interface Line {
  readonly taskId: string;
  readonly agentId: string;
  /** Inputs waiting for the line's next turn. */
  pending: string[];
  /**
   * Messages steered into the turn under way. One that lands as the turn ends can be taken and
   * never acted on; if it is still unanswered when the turn ends, it goes in again as the next.
   */
  steered: Map<string, string>;
  /** Messages already in `pending`, so a recovered follow-up is not handed over twice. */
  pendingIds: Set<string>;
  /**
   * Not run since Mingle (re)started or the agent came back: its next turn picks up the follow-ups
   * the store says are still unanswered, which the memory of the previous run took with it.
   */
  recovering: boolean;
  session?: HarnessSession | undefined;
  /** A turn is under way, or its session is opening. */
  active: boolean;
  /** Bumped whenever the line is let go, so a late event of an old session changes nothing. */
  generation: number;
  /** A turn of its session is under way, prompted or begun by the harness itself. */
  turning: boolean;
  /** What the turn under way is doing right now, for the console; unset between turns. */
  live?: LiveStep | undefined;
  /** Checks on background work after a turn ended with some still running. */
  watch?: ReturnType<typeof setInterval> | undefined;
  /** Backoff timer waiting to automatically resume this line after a transient failure. */
  retryTimer?: ReturnType<typeof setTimeout> | undefined;
  /** Timestamps (epoch ms) of recent transient retries within `LINE_RETRY_WINDOW_MS`. */
  retryAtStamps: number[];
  /** Its harness reported a failed compaction, or a turn too large for the context: why. */
  noRoom?: string | undefined;
  /**
   * Why its session is too full to go on (docs/spec.md 4.1, earayu/Mingle#222): the next run opens
   * a fresh one that starts from the brief, instead of resuming a context with no room left.
   */
  full?: string | undefined;
  /** Told to carry on since the last input it was handed (`LINE_NUDGES`). */
  nudges: number;
  /** The turn under way, or the one that just ended, finished a tool call. */
  acted: boolean;
}

/** What a line's turn is doing this moment: thinking, or running a tool (named, not yet finished). */
export interface LiveStep {
  readonly kind: "thinking" | "tool";
  readonly tool?: string;
  readonly at: number;
}

/** Values shorter than this are not taken out of a step: too likely to be ordinary words. */
const SECRET_MIN = 6;

/** Take the values of the line's variables out of what a step says (docs/spec.md 4.9: never stored). */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= SECRET_MIN) out = out.split(secret).join("••••");
  return out;
}

export class Lines {
  private readonly lines = new Map<string, Line>();
  private readonly deps: LineDeps;
  private stopping = false;

  constructor(deps: LineDeps) {
    this.deps = deps;
  }

  /** Work that was under way when Mingle stopped, or when the agent was paused, goes on. */
  restore(agentId?: string): void {
    for (const task of this.deps.store.activeLines(agentId)) {
      if (this.deps.paused(task.agentId)) continue;
      if (task.lineState === "running") {
        this.wake(
          task.id,
          "[mingle] Your work on this task was interrupted (Mingle restarted, or the owner paused and resumed you). Continue where you left off.",
        );
      } else this.schedule(task.agentId);
    }
  }

  /** Start a new task's line, now or once a line is free. */
  start(task: Task): void {
    this.line(task).pending.push(this.brief(task));
    this.schedule(task.agentId);
  }

  /** Hand the line something (`messageId`: the message it is): into the turn under way, or as its next. */
  wake(taskId: string, input: string, messageId?: string): void {
    const task = this.deps.store.taskById(taskId);
    if (!task || task.lineState === "ended") return;
    const line = this.line(task);
    this.clearRetry(line);
    if (line.active && line.session) {
      if (messageId) line.steered.set(messageId, input);
      // Someone answered or added something: what it waited for may be settled, and it gets nudges again.
      line.nudges = 0;
      if (task.waitingFor) this.deps.store.updateLine(task.id, { waitingFor: null });
      const session = line.session;
      // Refused (the turn just ended, say): it waits for the line's next turn instead.
      const later = () => {
        if (messageId) line.steered.delete(messageId);
        if (line.session === session && line.active) {
          if (messageId) {
            if (line.pendingIds.has(messageId)) return;
            line.pendingIds.add(messageId);
          }
          line.pending.push(input);
          return;
        }
        this.wake(taskId, input, messageId);
      };
      void session.deliver(input, randomUUID()).then((r) => r.outcome === "rejected" && later(), later);
      return;
    }
    if (messageId) {
      if (line.pendingIds.has(messageId)) return;
      line.pendingIds.add(messageId);
    }
    line.pending.push(input);
    if (task.lineState !== "running") this.deps.store.updateLine(task.id, { lineState: "queued" });
    this.schedule(task.agentId);
  }

  /** The agent's limit changed: start what waits, if there is room now. */
  reschedule(agentId: string): void {
    this.schedule(agentId);
  }

  /** What the line's turn is doing this moment, while one is under way. */
  live(taskId: string): LiveStep | undefined {
    const line = this.lines.get(taskId);
    return line?.active ? line.live : undefined;
  }

  /** How many lines of this agent are working or waiting for a free line. */
  busy(agentId: string): number {
    return this.deps.store.activeLines(agentId).length;
  }

  /** True when a line currently has a live turn or pending input scheduled in memory. */
  isActive(taskId: string): boolean {
    const line = this.lines.get(taskId);
    return Boolean(line && (line.active || line.pending.length > 0));
  }

  /** The owner stopped one task: its line ends for good. */
  async end(taskId: string): Promise<void> {
    const line = this.lines.get(taskId);
    this.lines.delete(taskId);
    this.deps.store.updateLine(taskId, { lineState: "ended" });
    this.deps.onSettled?.(taskId, "stopped");
    if (line) await this.letGo(line, true);
    const task = this.deps.store.taskById(taskId);
    if (task) this.schedule(task.agentId);
  }

  /**
   * The line closed its own task, from inside its turn (someone told it to stop): it ends for good
   * once this turn is over, without cutting off the command that closed it.
   */
  release(taskId: string): void {
    this.deps.store.updateLine(taskId, { lineState: "ended" });
    const line = this.lines.get(taskId);
    if (!line) return;
    line.pending = [];
    line.pendingIds.clear();
    line.steered.clear();
    if (!line.active) {
      this.lines.delete(taskId);
      void this.letGo(line, false);
    }
  }

  /**
   * `/stop`: every line of the agent stops its turn and waits; the next message handed to it wakes
   * it. Queued ones stay queued.
   */
  async stopAll(agentId: string): Promise<boolean> {
    let stopped = false;
    for (const line of [...this.lines.values()].filter((l) => l.agentId === agentId)) {
      if (!line.active && !line.retryTimer) continue;
      stopped = true;
      this.clearRetry(line);
      line.pending = [];
      line.pendingIds.clear();
      const gen = await this.letGo(line, true);
      if (line.generation === gen && this.deps.store.taskById(line.taskId)?.lineState !== "ended") {
        this.deps.store.updateLine(line.taskId, { lineState: "idle" });
      }
    }
    return stopped;
  }

  /** Paused or deleted: close the sessions, keep where each line stood for when it comes back. */
  async suspend(agentId: string): Promise<void> {
    for (const line of [...this.lines.values()].filter((l) => l.agentId === agentId)) {
      this.lines.delete(line.taskId);
      await this.letGo(line, true);
    }
  }

  async close(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.lines.values()].map((line) => this.letGo(line, false)));
    this.lines.clear();
  }

  private line(task: Task): Line {
    let line = this.lines.get(task.id);
    if (!line) {
      line = {
        taskId: task.id,
        agentId: task.agentId,
        pending: [],
        steered: new Map(),
        pendingIds: new Set(),
        recovering: true,
        active: false,
        generation: 0,
        turning: false,
        retryAtStamps: [],
        nudges: 0,
        acted: false,
      };
      this.lines.set(task.id, line);
    }
    return line;
  }

  /** The brief a line starts from: the task, the message it came from, and what is asked. */
  private brief(task: Task, previous?: string, again = false): string {
    const parts = [
      `[task=${task.id} from=${task.fromMessage ?? "-"} chat=${task.fromChat ?? "-"}] ${task.title}`,
      task.brief ?? "",
      this.deps.source?.(task) ?? "",
    ];
    if (task.summary) parts.push(`What you reported last time:\n${task.summary}`);
    if (again) parts.push(this.deps.thread?.(task) ?? "");
    if (previous) parts.push(previous);
    return parts.filter(Boolean).join("\n\n");
  }

  /** Start the lines that have something to do, while there is room. */
  private schedule(agentId: string): void {
    if (this.stopping || this.deps.paused(agentId)) return;
    const working = () => [...this.lines.values()].filter((l) => l.agentId === agentId && l.active).length;
    const most = this.deps.maxLines ?? this.deps.store.agent(agentId)?.maxLines ?? MAX_LINES;
    const waiting = this.deps.store
      .activeLines(agentId)
      .map((task) => ({ task, line: this.line(task) }))
      .filter(({ line }) => !line.active && !line.retryTimer);
    for (const { task, line } of waiting) {
      if (working() >= most) break;
      // Queued since a restart with nothing in hand: it starts from its brief again.
      if (!line.pending.length) line.pending.push(this.brief(task));
      void this.run(line);
    }
  }

  private async run(line: Line): Promise<void> {
    const { store } = this.deps;
    const task = store.taskById(line.taskId);
    const agent = task && store.agent(task.agentId);
    if (!task || !agent) {
      this.lines.delete(line.taskId);
      return;
    }
    line.active = true;
    line.nudges = 0;
    const gen = ++line.generation;
    store.updateLine(task.id, { lineState: "running", lineError: null, waitingFor: null });
    let session: HarnessSession;
    try {
      session = await this.open(line, agent, task, gen);
    } catch (error) {
      if (gen !== line.generation) return;
      const why = (error as Error).message;
      if (!this.tryTransientRetry(line, task, failureOf(error), why)) this.failed(line, task, why);
      return;
    }
    if (gen !== line.generation) {
      await session.dispose().catch(() => {});
      return;
    }
    line.session = session;
    if (task.sessionId !== session.id) store.updateLine(task.id, { sessionId: session.id });
    if (line.recovering) {
      line.recovering = false;
      for (const { id, input } of this.deps.unanswered(task)) {
        if (!line.pendingIds.has(id)) line.pending.push(input);
      }
    }
    // A new conversation instead of the old one: it starts from the brief, not from nothing.
    const fresh = Boolean(task.sessionId) && !session.resumed;
    const input = line.pending.join("\n\n");
    line.pending = [];
    line.pendingIds.clear();
    const text = fresh ? this.brief(task, input, true) : input;
    const result = await session.deliver(text, randomUUID()).catch((error: Error) => ({
      outcome: "rejected" as const,
      reason: error.message,
    }));
    if (result.outcome === "rejected" && gen === line.generation) {
      const why = result.reason ?? "the harness refused the input";
      if (!this.tryTransientRetry(line, task, undefined, why)) this.failed(line, task, why);
    }
  }

  private async open(line: Line, agent: Agent, task: Task, gen: number): Promise<HarnessSession> {
    const dir = this.deps.dir(agent, task);
    mkdirSync(dir, { recursive: true });
    const own = (await this.deps.agentEnv(agent.id)) ?? {};
    const base = this.deps.baseEnv?.() ?? {};
    const mine = this.deps.env(agent, task);
    const env = { ...base, ...own, ...mine };
    const effectiveHarness = task.lineHarness ?? agent.harness;
    const effectiveModel =
      task.lineModel != null ? task.lineModel : effectiveHarness === agent.harness ? agent.model : null;
    const effectiveEffort = effectiveHarness === agent.harness && effectiveModel === agent.model ? agent.effort : null;
    const options = {
      harness: effectiveHarness,
      model: effectiveModel,
      effort: effectiveEffort,
      cwd: dir,
      appendSystemPrompt: this.deps.manual(agent, task),
      env,
    };
    // The owner's variables, the proxy (it can carry a password) and the line's token; not Mingle's
    // own address or the CLI's path, which steps name all the time. Longest first, so a value that
    // contains another is taken out whole.
    const secrets = [...Object.values(base), ...Object.values(own), mine.MINGLE_TOKEN ?? ""].sort(
      (x, y) => y.length - x.length,
    );
    const subject = (input?: string) => (input ? toolSubject(input, (text) => redact(text, secrets)) : undefined);
    const events = {
      onTurnStarted: () => {
        if (gen !== line.generation) return;
        line.turning = true;
        line.acted = false;
        this.unwatch(line);
      },
      onActivity: (kind: "thinking" | "tool", detail?: string, input?: string) => {
        if (gen !== line.generation) return;
        line.live = { kind, ...(kind === "tool" && detail ? { tool: detail } : {}), at: Date.now() };
        this.deps.onActivity?.(task.id, kind, detail, subject(input));
      },
      onToolInput: (tool: string, input: string) => {
        if (gen !== line.generation) return;
        this.deps.onStep?.(task.id, "input", tool, subject(input));
      },
      onAction: (tool: string, input?: string) => {
        if (gen !== line.generation) return;
        this.deps.onStep?.(task.id, "end", tool, subject(input));
        line.live = undefined;
        line.acted = true;
        const action = { at: Date.now(), tool, detail: actionDetail(input, (text) => redact(text, secrets)) };
        if (this.deps.onAction) this.deps.onAction(task.id, action);
        else this.deps.store.addTaskAction(task.id, action);
      },
      onTurnEnded: (outcome: TurnEnd) => {
        if (gen !== line.generation) return;
        line.turning = false;
        line.live = undefined;
        if (outcome.kind === "failed" && outcome.failure === "input_too_large") {
          line.noRoom ??= `input too large${outcome.reason ? `: ${outcome.reason}` : ""}`;
        }
        // Judged while the session is still open: a rested line has no session to ask later.
        line.full ??= fullReason({
          ...(line.noRoom !== undefined ? { noRoom: line.noRoom } : {}),
          tokens: line.session?.contextTokens?.() ?? null,
          contextWindow: line.session?.contextWindow?.() ?? null,
        });
        void this.ended(line, outcome);
      },
      onCompaction: (outcome: "completed" | "aborted" | "failed", trigger?: string, reason?: string) => {
        if (gen !== line.generation) return;
        if (outcome === "failed") {
          line.noRoom = `compaction failed${reason ? `: ${reason}` : ""}`;
          this.deps.log?.(`line ${task.id}: compaction failed (${trigger ?? "auto"}${reason ? `: ${reason}` : ""})`);
        } else if (outcome === "completed") line.noRoom = undefined;
      },
    };
    const full = line.full;
    line.full = undefined;
    line.noRoom = undefined;
    if (full && task.sessionId) {
      this.deps.log?.(`line ${task.id}: session full (${full}); starting over from the brief`);
      try {
        return await this.deps.harness.open({ ...options, resume: null }, events);
      } catch (error) {
        // Still full: the next run tries a fresh session again rather than the full one.
        line.full = full;
        throw error;
      }
    }
    try {
      return await this.deps.harness.open({ ...options, resume: task.sessionId }, events);
    } catch (error) {
      // The old conversation would not open: a new one, which starts from the brief.
      if (!task.sessionId) throw error;
      this.deps.log?.(`line ${task.id}: could not resume (${(error as Error).message}); starting over`);
      // `resumed` is false on it, so the brief goes with the input.
      return await this.deps.harness.open({ ...options, resume: null }, events);
    }
  }

  /** A turn ended: the next input goes in, or the session closes until the next follow-up. */
  private async ended(line: Line, outcome: TurnEnd): Promise<void> {
    const { store } = this.deps;
    const task = store.taskById(line.taskId);
    if (!task) return;
    // It closed its own task in this turn: nothing more to do, ever.
    if (task.lineState === "ended") {
      this.lines.delete(line.taskId);
      this.deps.onSettled?.(line.taskId, "unanswered");
      await this.letGo(line, false);
      this.schedule(line.agentId);
      return;
    }
    if (outcome.kind === "failed") {
      const why = outcome.reason ?? outcome.failure ?? "the turn failed";
      if (!this.tryTransientRetry(line, task, outcome.failure, why)) this.failed(line, task, why);
      return;
    }
    // What came in during the turn and is still unanswered: it may never have been seen.
    for (const [id, input] of line.steered) {
      if (store.message(id)?.state === "delivered") line.pending.push(input);
    }
    line.steered.clear();
    // Too full to take the next input: a fresh session takes it, from the brief.
    if (line.pending.length && line.session && line.full) {
      await this.letGo(line, false);
      void this.run(line);
      return;
    }
    if (line.pending.length && line.session) {
      const input = line.pending.join("\n\n");
      line.pending = [];
      line.pendingIds.clear();
      line.nudges = 0;
      if (task.waitingFor) store.updateLine(task.id, { waitingFor: null });
      const gen = line.generation;
      const result = await line.session.deliver(input, randomUUID()).catch((error: Error) => ({
        outcome: "rejected" as const,
        reason: error.message,
      }));
      // Refused: the line would wait for a turn that never comes. It stops with an error, which the
      // main session hears about, and the next follow-up starts it again.
      if (result.outcome === "rejected" && gen === line.generation) {
        const why = result.reason ?? "the harness refused the input";
        if (!this.tryTransientRetry(line, task, undefined, why)) this.failed(line, task, why);
      }
      return;
    }
    // Still working in the background: the harness wakes the session when that work ends.
    if (task.status === "in_progress" && (line.session?.background?.() ?? 0) > 0) {
      this.watch(line);
      return;
    }
    // Stopped short: its task is open, it did not say what it waits for, and nothing will wake it.
    if (
      outcome.kind === "completed" &&
      !outcome.empty &&
      task.status === "in_progress" &&
      !task.waitingFor &&
      line.session &&
      !line.full &&
      (line.nudges === 0 || (line.nudges < LINE_NUDGES && line.acted))
    ) {
      line.nudges += 1;
      this.deps.log?.(`line ${task.id}: turn ended with the task open and no task wait; nudging (${line.nudges})`);
      const gen = line.generation;
      const result = await line.session.deliver(lineNudge(task.id), randomUUID()).catch((error: Error) => ({
        outcome: "rejected" as const,
        reason: error.message,
      }));
      if (result.outcome !== "rejected" || gen !== line.generation) return;
      // Refused: no turn comes of it, so the line rests as after any turn.
      this.deps.log?.(`line ${task.id}: nudge refused (${result.reason ?? "no reason"}); resting`);
    }
    await this.rest(line);
  }

  /** Nothing more to do for now: the session closes until the next follow-up. */
  private async rest(line: Line): Promise<void> {
    this.deps.onSettled?.(line.taskId, "unanswered");
    const gen = await this.letGo(line, false);
    if (line.generation === gen && this.deps.store.taskById(line.taskId)?.lineState === "running") {
      this.deps.store.updateLine(line.taskId, { lineState: "idle" });
    }
    this.schedule(line.agentId);
  }

  /**
   * Keep the session open while its background work runs. Once none runs and no turn has begun for
   * `settleMs`, rest.
   */
  private watch(line: Line): void {
    this.unwatch(line);
    const settle = this.deps.settleMs ?? SETTLE_MS;
    const every = Math.max(10, Math.min(1000, settle / 3));
    const gen = line.generation;
    let quietSince: number | undefined;
    line.watch = setInterval(() => {
      if (gen !== line.generation || line.turning || !line.session) return this.unwatch(line);
      if ((line.session.background?.() ?? 0) > 0) {
        quietSince = undefined;
        return;
      }
      quietSince ??= Date.now();
      if (Date.now() - quietSince < settle) return;
      this.unwatch(line);
      this.deps.log?.(`line ${line.taskId}: background work ended without starting a new turn; resting`);
      void this.rest(line);
    }, every);
    line.watch.unref?.();
  }

  private unwatch(line: Line): void {
    clearInterval(line.watch);
    line.watch = undefined;
  }

  private clearRetry(line: Line): void {
    clearTimeout(line.retryTimer);
    line.retryTimer = undefined;
  }

  private shouldRetryTransient(failure: Failure | undefined, reason: string): boolean {
    if (failure && LINE_NON_RETRYABLE.has(failure)) return false;
    if (failure === "overloaded" || failure === "rate_limited" || failure === "provider") return true;
    return isTransientErrorReason(reason);
  }

  private tryTransientRetry(line: Line, task: Task, failure: Failure | undefined, reason: string): boolean {
    if (this.stopping || this.deps.paused(task.agentId)) return false;
    if (!this.shouldRetryTransient(failure, reason)) return false;
    const schedule = this.deps.transientRetryMs ?? LINE_TRANSIENT_RETRY_MS;
    const now = Date.now();
    line.retryAtStamps = line.retryAtStamps.filter((t) => now - t <= LINE_RETRY_WINDOW_MS);
    const attempt = line.retryAtStamps.length;
    if (attempt >= schedule.length) return false;
    const delayMs = schedule[attempt] as number;
    line.retryAtStamps.push(now);
    const tryNum = attempt + 1;
    this.deps.log?.(
      `line ${task.id}: transient failure (${reason.slice(0, 160)}); retrying in ${Math.round(delayMs / 1000)}s (attempt ${tryNum}/${schedule.length})`,
    );
    const savedSteered: string[] = [];
    for (const [id, input] of line.steered) {
      if (this.deps.store.message(id)?.state === "delivered") savedSteered.push(input);
    }
    this.clearRetry(line);
    void this.letGo(line, false).then((gen) => {
      if (this.stopping || line.generation !== gen) return;
      const latest = this.deps.store.taskById(task.id);
      if (!latest || latest.lineState === "ended" || this.deps.paused(task.agentId)) return;
      this.deps.store.updateLine(task.id, { lineState: "queued", lineError: null });
      line.retryTimer = setTimeout(() => {
        line.retryTimer = undefined;
        if (this.stopping || line.generation !== gen) return;
        const current = this.deps.store.taskById(task.id);
        if (!current || current.lineState === "ended" || this.deps.paused(task.agentId)) return;
        line.pending.unshift(
          `[mingle] 上游接口/网络发生瞬时异常（${reason.slice(0, 160)}），已退避等待并自动续跑（第 ${tryNum}/${schedule.length} 次），请从中断处继续完成任务。`,
          ...savedSteered,
        );
        this.schedule(task.agentId);
      }, delayMs);
      line.retryTimer.unref?.();
    });
    return true;
  }

  private failed(line: Line, task: Task, why: string): void {
    this.clearRetry(line);
    this.deps.log?.(`line ${task.id}: ${why}`);
    this.deps.store.updateLine(task.id, { lineState: "error", lineError: why.slice(0, 300) });
    this.deps.onSettled?.(task.id, "failed");
    this.deps.note(
      task.agentId,
      `[mingle] The work on task ${task.id} ("${task.title}") stopped with an error: ${why.slice(0, 300)}. Tell the person who asked, or start it again with task run.`,
    );
    void this.letGo(line, false).then(() => this.schedule(task.agentId));
  }

  private async letGo(line: Line, abort: boolean): Promise<number> {
    const gen = ++line.generation;
    line.active = false;
    line.turning = false;
    line.live = undefined;
    line.steered.clear();
    this.unwatch(line);
    this.clearRetry(line);
    const session = line.session;
    line.session = undefined;
    if (!session) return gen;
    if (abort) await session.abort().catch(() => false);
    await session.dispose().catch(() => {});
    return gen;
  }
}

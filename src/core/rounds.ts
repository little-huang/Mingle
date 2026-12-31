import { randomUUID } from "node:crypto";
import type { Harness, HarnessSession } from "../harness/harness.ts";
import type { Agent, Store } from "../store/store.ts";
import { STALL_MS } from "./runtime.ts";

/**
 * Isolated rounds (docs/spec.md 4.6 "独立回合"): a reminder set with `--isolated` fires in a one-off
 * session of the agent's own instead of its main conversation. The same agent — same guide, same
 * home, same `mingle` CLI — reads, checks and speaks if there is something to say; when the turn
 * ends the session is closed and nothing of it is resumed, so a patrol that finds all is well every
 * half hour adds nothing to the main session's context.
 *
 * Kept thin on purpose: one turn, no follow-ups, no task. It shares the agent's lines limit (at most
 * `maxLines` rounds at once; more wait their turn), has the same stall limit as a main turn, and is
 * let go on `/stop`, pause, delete and shutdown.
 */

export interface RoundDeps {
  readonly store: Store;
  readonly harness: Harness;
  /** The agent's home: the round reads `MEMORY.md` and `notes/` where the main session does. */
  readonly homeDir: (agent: Agent) => string;
  /** The guide the session opens with: the main session's, from the same source. */
  readonly manual: (agent: Agent, envNames: readonly string[]) => string;
  /** Mingle's variables for one round: its own token, revoked by `revoke` when the round ends. */
  readonly env: (agent: Agent, roundId: string) => Record<string, string>;
  readonly revoke: (roundId: string) => void;
  readonly baseEnv?: () => Readonly<Record<string, string>>;
  readonly agentEnv: (agentId: string) => Promise<Record<string, string>> | undefined;
  /** The agent cannot run now (paused, being deleted). */
  readonly paused: (agentId: string) => boolean;
  /** Undefined uses `STALL_MS`. */
  readonly stallMs?: number;
  readonly log?: (line: string) => void;
}

interface Round {
  readonly id: string;
  readonly agentId: string;
  /** The reminder it is for: one of a reminder's rounds at a time. */
  readonly key: string;
  readonly input: string;
  session?: HarnessSession | undefined;
  stall?: ReturnType<typeof setTimeout> | undefined;
  lastProgress: number;
  done: boolean;
  finished: Promise<void>;
  finish: () => void;
}

export class Rounds {
  private readonly deps: RoundDeps;
  /** Running and waiting rounds, by round id, in the order they came. */
  private readonly rounds = new Map<string, Round>();
  private readonly running = new Set<string>();
  private stopping = false;

  constructor(deps: RoundDeps) {
    this.deps = deps;
  }

  /**
   * A round for `key` (a reminder id) with `input`. False when one for the same key is still running
   * or waiting: a slow patrol is not started twice.
   */
  start(agentId: string, key: string, input: string): boolean {
    if (this.stopping || this.deps.paused(agentId)) return false;
    for (const round of this.rounds.values()) if (round.key === key && !round.done) return false;
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const round: Round = {
      id: `round-${randomUUID()}`,
      agentId,
      key,
      input,
      lastProgress: Date.now(),
      done: false,
      finished,
      finish,
    };
    this.rounds.set(round.id, round);
    this.schedule(agentId);
    return true;
  }

  /** Rounds of the agent running or waiting. */
  busy(agentId: string): number {
    return [...this.rounds.values()].filter((r) => r.agentId === agentId && !r.done).length;
  }

  /** `/stop`, pause or delete: every round of the agent ends now, waiting ones too. True if any did. */
  async stopAll(agentId: string): Promise<boolean> {
    const mine = [...this.rounds.values()].filter((r) => r.agentId === agentId && !r.done);
    await Promise.all(mine.map((r) => this.end(r, true)));
    return mine.length > 0;
  }

  async close(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.rounds.values()].map((r) => this.end(r, true)));
  }

  /** Every round has ended. For tests. */
  async settled(): Promise<void> {
    while ([...this.rounds.values()].some((r) => !r.done))
      await Promise.all([...this.rounds.values()].map((r) => r.finished));
  }

  /** Start the rounds that wait, while the agent has room (its lines limit). */
  private schedule(agentId: string): void {
    if (this.stopping || this.deps.paused(agentId)) return;
    const most = this.deps.store.agent(agentId)?.maxLines ?? 1;
    for (const round of this.rounds.values()) {
      if (round.agentId !== agentId || round.done || this.running.has(round.id)) continue;
      const busy = [...this.running].filter((id) => this.rounds.get(id)?.agentId === agentId).length;
      if (busy >= most) break;
      this.running.add(round.id);
      void this.run(round);
    }
  }

  private async run(round: Round): Promise<void> {
    const { store, harness } = this.deps;
    const agent = store.agent(round.agentId);
    if (!agent) return this.end(round, false);
    try {
      const own = harness.acceptsEnv?.(agent.harness) === false ? {} : ((await this.deps.agentEnv(agent.id)) ?? {});
      if (round.done) return;
      const session = await harness.open(
        {
          harness: agent.harness,
          model: agent.model,
          effort: agent.effort,
          cwd: this.deps.homeDir(agent),
          // Never the main conversation, never an earlier round: a new session each time.
          resume: null,
          appendSystemPrompt: this.deps.manual(agent, Object.keys(own)),
          env: { ...this.deps.baseEnv?.(), ...own, ...this.deps.env(agent, round.id) },
        },
        {
          onTurnStarted: () => this.progress(round),
          onActivity: () => this.progress(round),
          onAction: () => this.progress(round),
          onProgress: () => this.progress(round),
          onTurnEnded: (outcome) => {
            if (outcome.kind === "failed")
              this.deps.log?.(
                `${round.agentId}: isolated round for ${round.key} failed (${outcome.failure ?? "unknown"}${outcome.reason ? `: ${outcome.reason}` : ""})`,
              );
            // One turn and done: background work it left is stopped with the session.
            void this.end(round, false);
          },
        },
      );
      if (round.done) {
        await session.dispose().catch(() => {});
        return;
      }
      round.session = session;
      this.watch(round);
      const result = await session.deliver(round.input, randomUUID());
      if (result.outcome === "rejected") {
        this.deps.log?.(`${round.agentId}: isolated round for ${round.key} refused: ${result.reason ?? "rejected"}`);
        await this.end(round, false);
      }
    } catch (error) {
      this.deps.log?.(`${round.agentId}: isolated round for ${round.key} could not run: ${(error as Error).message}`);
      await this.end(round, false);
    }
  }

  private progress(round: Round): void {
    round.lastProgress = Date.now();
  }

  /** A round that reports nothing for the stall limit is stuck: it ends, and its process with it. */
  private watch(round: Round): void {
    const limit = this.deps.stallMs ?? STALL_MS;
    const check = (wait: number) => {
      round.stall = setTimeout(() => {
        if (round.done) return;
        const quiet = Date.now() - round.lastProgress;
        if (quiet < limit) return check(limit - quiet);
        this.deps.log?.(
          `${round.agentId}: isolated round for ${round.key} made no progress for ${Math.round(quiet / 1000)}s; stopping it`,
        );
        void this.end(round, true);
      }, wait);
      round.stall.unref?.();
    };
    check(limit);
  }

  private async end(round: Round, abort: boolean): Promise<void> {
    if (round.done) return;
    round.done = true;
    clearTimeout(round.stall);
    this.deps.revoke(round.id);
    const session = round.session;
    round.session = undefined;
    const wasRunning = this.running.delete(round.id);
    try {
      if (session && abort) await session.abort().catch(() => false);
      if (session) await session.dispose().catch(() => {});
    } finally {
      this.rounds.delete(round.id);
      round.finish();
      if (wasRunning) this.schedule(round.agentId);
    }
  }
}

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runtime, Session } from "@botiverse/oar";
import { type ScriptedTurn, scriptedRuntime } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import { Lines, MAX_LINES } from "../src/core/lines.ts";
import { renderManual } from "../src/core/manual.ts";
import { type Harness, type HarnessEvents, type OpenOptions, oarHarness } from "../src/harness/harness.ts";
import { Store } from "../src/store/store.ts";
import { messageIds, nudged, type Rig, rig, runCli, runCliNode, until } from "./helpers.ts";

/** Several things at once (docs/spec.md 4.13): lines beside the main session. */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const env = (t: ScriptedTurn) => t.options.env as Record<string, string>;
// Either separator: the line's directory is a Windows path there.
const isLine = (t: ScriptedTurn) => /[\\/]lines[\\/]/.test(String(t.options.cwd));
/** The message a line's brief says it is for. */
const fromOf = (input: string) => input.match(/\[task=t\w+ from=(m\w+)/)?.[1] as string;
const taskOf = (input: string) => input.match(/\[task=(t\w+)/)?.[1] as string;

describe("lines", () => {
  it("finishes the active turn and applies a new effort to the next session and parallel task", async () => {
    const gate = Promise.withResolvers<void>();
    const opened: (string | null)[] = [];
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          await runCli(env(t), ["task", "done", taskOf(t.input)], "Checked.");
          return;
        }
        await gate.promise;
        const id = messageIds(t.input)[0] as string;
        await runCli(env(t), ["task", "run", "Check", "--from", id], "Check in parallel.");
        await runCli(env(t), ["message", "reply", id], "Started.");
      },
      {
        wrap: (h) => ({
          ...h,
          open: ({ effort, ...options }, events) => {
            opened.push(effort ?? null);
            return h.open(options, events);
          },
        }),
      },
    );
    const { agentId, mingle, channel } = current;
    channel.receive({ text: "Check this" });
    try {
      await until(() => current?.turns.length === 1);
      await mingle.updateAgent(agentId, { effort: "high" });
      expect(opened).toEqual([null]);
    } finally {
      gate.resolve();
    }
    await until(() => channel.sent.some((m) => m.text === "Started.") && opened.length >= 3);
    expect(opened).toEqual([null, "high", "high"]);
  });

  it("works on a long task beside the main session, answers in the chat, and takes follow-ups", async () => {
    const front: string[] = [];
    const line: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let task = "";
    current = await rig(async (t) => {
      if (isLine(t)) {
        line.push(t.input);
        if (t.input.includes("[task=")) {
          task = taskOf(t.input);
          // Busy for a while: the main session must stay free meanwhile.
          await gate;
          await runCli(env(t), ["message", "reply", fromOf(t.input)], "Fixed: PR #12.");
          await runCli(env(t), ["task", "done", task], "Fixed the token refresh. PR #12. Learned: run pnpm test:web.");
        } else {
          const id = messageIds(t.input)[0] as string;
          await runCli(env(t), ["message", "reply", id], "Signup is fixed too.");
        }
        return;
      }
      front.push(t.input);
      for (const id of messageIds(t.input)) {
        if (t.input.includes("Fix the login")) {
          await runCli(env(t), ["task", "run", "Fix the login", "--from", id], "Safari only. Open a PR.");
          await runCli(env(t), ["message", "reply", id], "On it.");
        } else await runCli(env(t), ["message", "reply", id], "10:30.");
      }
    });
    const { mingle, channel, agentId } = current;

    channel.receive({ text: "@Alex Fix the login on Safari" });
    await until(() => task && channel.sent.some((m) => m.text === "On it.") && !mingle.runtime(agentId)?.busy);
    // Both the console and the menu need the count without changing the main session's status.
    for (const path of ["/v1/admin/status", "/v1/admin/summary"]) {
      const { agents } = (await current.admin("GET", path)).json as { agents: unknown[] };
      expect(agents[0]).toMatchObject({ status: "idle", doing: 1 });
    }
    writeFileSync(
      join(current.home, "runtime.json"),
      JSON.stringify({ url: current.url, adminToken: mingle.adminToken }),
    );
    const status = await runCliNode({ MINGLE_HOME: current.home }, ["status"]);
    expect(status.stdout).toContain("  1 under way\n");
    // While the line works, the main session answers something else at once.
    channel.receive({ text: "@Alex when is the meeting?" });
    await until(() => channel.sent.some((m) => m.text === "10:30."));
    expect(line).toHaveLength(1);
    release();

    // The line answers under the message it came from, as the agent.
    await until(() => channel.sent.some((m) => m.text === "Fixed: PR #12."));
    const fixed = channel.sent.find((m) => m.text === "Fixed: PR #12.");
    const asked = channel.sent.find((m) => m.text === "On it.");
    expect(fixed?.replyTo).toBe(asked?.replyTo);
    await until(() => mingle.store.task(agentId, task)?.status === "done");
    expect(line[0]).toContain("Safari only. Open a PR.");

    // A reply to the line's answer goes to the line, not the main session.
    channel.receive({ text: "Can you look at signup too?", replyTo: fixed?.platformId as string });
    await until(() => channel.sent.some((m) => m.text === "Signup is fixed too."));
    expect(line.at(-1)).toContain("Can you look at signup too?");
    expect(front.join("\n")).not.toContain("Can you look at signup too?");
    expect(mingle.store.task(agentId, task)?.status).toBe("in_progress");

    // Local patch: the summary wakes the main session right away without waiting for another chat message.
    await until(() => front.some((input) => input.includes("Learned: run pnpm test:web.")));
    expect(front.join("\n")).toContain(`Task ${task} ("Fix the login") is done`);
    // Nothing was left unanswered or nudged.
    expect(front.join("\n")).not.toContain("Not answered yet");
  });

  it("falls back to an owner note when a line finishes while the agent is paused", async () => {
    current = await rig(async () => {});
    const { mingle, channel, agentId } = current;
    channel.receive({ text: "@Alex start paused job" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0] as { id: string };
    const from = mingle.store.chatMessages(chat.id, 1)[0]?.id as string;
    const task = mingle.store.createLineTask({
      agentId,
      title: "Paused job",
      fromMessage: from,
      fromChat: chat.id,
      brief: "work",
    });
    await mingle.pauseAgent(agentId);
    mingle.doneTask(agentId, task.id, "Finished while paused.");
    expect(
      mingle.store
        .ownerNotes(agentId)
        .map((n) => n.body)
        .join("\n"),
    ).toContain("Finished while paused.");
  });

  it("keeps a line to its task, and only lines finish tasks", async () => {
    let lineEnv: Record<string, string> | undefined;
    let frontEnv: Record<string, string> | undefined;
    current = await rig(async (t) => {
      if (isLine(t)) {
        lineEnv = env(t);
        return;
      }
      frontEnv = env(t);
      const id = messageIds(t.input)[0];
      if (id && t.input.includes("work")) await runCli(env(t), ["task", "run", "Work", "--from", id], "Do it.");
    });
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex some work", chat: { platformId: "-200", kind: "group", name: "Other" } });
    const asLine = await until(() => lineEnv);
    const asFront = await until(() => frontEnv);
    await until(() => !mingle.runtime(agentId)?.busy);
    channel.receive({ text: "@Alex hello" });
    const elsewhere = await until(
      () =>
        mingle.store.agentConversations(agentId, { chats: 5, messages: 5 }).find((c) => c.chat.name === "Weekend hikes")
          ?.messages[0]?.id,
    );

    const reply = await runCli(asLine, ["message", "reply", elsewhere], "hi");
    expect(reply.code).not.toBe(0);
    expect(reply.stderr + reply.stdout).toContain("line_out_of_scope");
    const remind = await runCli(asLine, ["reminder", "set", "x", "--in", "1h", "--chat", "c1"]);
    expect(remind.stderr + remind.stdout).toContain("line_out_of_scope");
    const nested = await runCli(asLine, ["task", "run", "More", "--from", elsewhere], "x");
    expect(nested.stderr + nested.stdout).toContain("line_out_of_scope");
    const me = await runCli(asLine, ["whoami"]);
    expect(me.stdout).toContain("this session works on t");
    const done = await runCli(asFront, ["task", "done", "t1"], "x");
    expect(done.stderr + done.stdout).toContain("line_only");
  });

  it("runs at most its limit of lines at once and starts the next when one is free", async () => {
    const gates: (() => void)[] = [];
    let running = 0;
    let most = 0;
    current = await rig(async (t) => {
      if (isLine(t)) {
        running++;
        most = Math.max(most, running);
        await new Promise<void>((r) => gates.push(r));
        running--;
        await runCli(env(t), ["task", "done", taskOf(t.input)], "done");
        return;
      }
      for (const id of messageIds(t.input)) await runCli(env(t), ["task", "run", `Job ${id}`, "--from", id], "go");
    });
    const { channel, mingle, agentId } = current;
    // 32 by default; set lower here so the test stays small (docs/spec.md 4.13).
    expect(mingle.agent(agentId).maxLines).toBe(MAX_LINES);
    expect(MAX_LINES).toBe(32);
    const LIMIT = 3;
    mingle.setMaxLines(agentId, LIMIT);
    for (let i = 0; i < LIMIT + 2; i++) {
      channel.receive({ text: `@Alex job ${i}`, chat: { platformId: `-3${i}`, kind: "group", name: `G${i}` } });
    }
    // The main session may start the later ones in a later turn than the first three.
    await until(() => gates.length === LIMIT && mingle.store.activeLines(agentId).length === LIMIT + 2);
    await new Promise((r) => setTimeout(r, 200));
    expect(gates).toHaveLength(LIMIT);
    expect(mingle.store.activeLines(agentId).filter((t) => t.lineState === "queued")).toHaveLength(2);
    gates.shift()?.();
    await until(() => gates.length === LIMIT);
    // The fourth started once one finished; raising the limit starts the fifth at once.
    expect(mingle.store.activeLines(agentId).filter((t) => t.lineState === "queued")).toHaveLength(1);
    mingle.setMaxLines(agentId, LIMIT + 1);
    await until(() => gates.length === LIMIT + 1);
    expect(mingle.store.activeLines(agentId).filter((t) => t.lineState === "queued")).toHaveLength(0);
    expect(() => mingle.setMaxLines(agentId, 0)).toThrow("max_lines_invalid");
    expect(() => mingle.setMaxLines(agentId, 129)).toThrow("max_lines_invalid");
    expect(() => mingle.setMaxLines(agentId, 2.5)).toThrow("max_lines_invalid");
    for (const open of gates.splice(0)) open();
    await until(() => mingle.store.activeLines(agentId).length === 0);
    expect(most).toBe(LIMIT + 1);
  });

  it("stops every line with /stop, one from the console, and carries on after a restart", async () => {
    let started = 0;
    current = await rig(async (t) => {
      if (isLine(t)) {
        started++;
        await new Promise(() => {}); // works until stopped
        return;
      }
      const id = messageIds(t.input)[0];
      if (id && t.input.includes("job")) await runCli(env(t), ["task", "run", "Job", "--from", id], "go");
    });
    const { channel, mingle, agentId, admin } = current;
    channel.receive({ text: "@Alex job" });
    await until(() => started === 1);
    const task = mingle.store.activeLines(agentId)[0]?.id as string;
    expect(await mingle.stopAgent(agentId)).toBe(true);
    await until(() => mingle.store.task(agentId, task)?.lineState === "idle");
    // Still in progress: the next message about it wakes it again.
    expect(mingle.store.task(agentId, task)?.status).toBe("in_progress");

    mingle.lines.wake(task, "go on");
    await until(() => started === 2);
    // Work under way when Mingle stops (here: its sessions let go) carries on when it starts again.
    await mingle.lines.suspend(agentId);
    expect(mingle.store.task(agentId, task)?.lineState).toBe("running");
    mingle.lines.restore(agentId);
    await until(() => started === 3);
    await admin("POST", `/v1/admin/agents/${agentId}/tasks/${task}/close`);
    await until(() => mingle.store.task(agentId, task)?.lineState === "ended");
    expect(mingle.store.task(agentId, task)?.status).toBe("closed");
  });

  it("brings the conversation to a line, starts one line per message, and stops it when the task is closed", async () => {
    let started = 0;
    let brief = "";
    let frontEnv: Record<string, string> | undefined;
    let from = "";
    current = await rig(async (t) => {
      if (isLine(t)) {
        started++;
        if (!brief) brief = t.input;
        await new Promise(() => {}); // works until stopped
        return;
      }
      frontEnv = env(t);
      const id = messageIds(t.input).at(-1);
      if (id && t.input.includes("migrate")) {
        from = id;
        await runCli(env(t), ["task", "run", "Migrate", "--from", id], "Move the table.");
      }
    });
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "The orders table is the one in Postgres, not MySQL" });
    channel.receive({ text: "@Alex migrate it please" });
    await until(() => started === 1 && brief);
    // The brief carries the message itself and what came before it, not only their IDs.
    expect(brief).toContain("Move the table.");
    expect(brief).toContain("migrate it please");
    expect(brief).toContain("the one in Postgres, not MySQL");
    expect(brief).toContain(`--around ${from}`);

    // A second line for the same message is refused: the follow-up goes to the first.
    const again = await runCli(frontEnv as Record<string, string>, ["task", "run", "Migrate", "--from", from], "x");
    expect(again.code).not.toBe(0);
    expect(again.stderr + again.stdout).toContain("already_running");
    expect(mingle.store.activeLines(agentId)).toHaveLength(1);

    // "Drop it": the main session closes the task, and the line stops at once.
    const task = mingle.store.activeLines(agentId)[0]?.id as string;
    const closed = await runCli(frontEnv as Record<string, string>, ["task", "update", task, "--status", "closed"]);
    expect(closed.code).toBe(0);
    await until(() => mingle.store.task(agentId, task)?.lineState === "ended");
    expect(mingle.store.task(agentId, task)?.status).toBe("closed");
    // Once closed, the same message may start a line again.
    const restart = await runCli(frontEnv as Record<string, string>, ["task", "run", "Migrate", "--from", from], "x");
    expect(restart.code).toBe(0);
  });

  it("keeps a follow-up that waits for a free line across a restart", async () => {
    const cap = 3;
    const quickInputs: string[] = [];
    let runs = 0;
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          if (/\] quick\n/.test(t.input) || t.input.includes("FOLLOWUP")) quickInputs.push(t.input);
          if (/\] quick\n/.test(t.input) && !t.input.includes("reported last time")) {
            await runCli(env(t), ["message", "reply", fromOf(t.input)], "Quick done.");
            await runCli(env(t), ["task", "done", taskOf(t.input)], "ok");
          } else if (t.input.includes("[task=") && !t.input.includes("FOLLOWUP")) {
            await new Promise(() => {}); // busy until stopped
          }
          return;
        }
        for (const id of messageIds(t.input))
          await runCli(env(t), ["task", "run", runs++ === 0 ? "quick" : "slow", "--from", id], "go");
      },
      { maxLines: cap },
    );
    const { channel, mingle, agentId } = current;
    const group = (n: string) => ({ platformId: `-7${n}`, kind: "group" as const, name: `G${n}` });
    channel.receive({ text: "@Alex quick", chat: group("q") });
    await until(() => channel.sent.some((m) => m.text === "Quick done."));
    await until(() => mingle.store.activeLines(agentId).length === 0);
    mingle.setMaxLines(agentId, 3);
    for (let i = 0; i < 3; i++) channel.receive({ text: `@Alex slow ${i}`, chat: group(String(i)) });
    await until(() => mingle.store.activeLines(agentId).filter((t) => t.lineState === "running").length === 3);

    // A follow-up to the finished work waits: every line is busy.
    const quick = channel.sent.find((m) => m.text === "Quick done.");
    channel.receive({ text: "FOLLOWUP: signup too", replyTo: quick?.platformId as string, chat: group("q") });
    await until(() => mingle.store.activeLines(agentId).some((t) => t.lineState === "queued"));

    // Mingle stops and starts again before a line is free; the follow-up must not be lost.
    await mingle.lines.suspend(agentId);
    mingle.lines.restore(agentId);
    const slow = mingle.store.activeLines(agentId).find((t) => t.title === "slow");
    await mingle.lines.end(slow?.id as string);
    await until(() => quickInputs.some((i) => i.includes("FOLLOWUP: signup too")));
    expect(quickInputs.filter((i) => i.includes("FOLLOWUP: signup too"))).toHaveLength(1);
  });

  it("does not leave a line working when the harness refuses its next input", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    let events: HarnessEvents | undefined;
    let delivered = 0;
    const harness = {
      open: async (_options: unknown, e: HarnessEvents) => {
        events = e;
        return {
          id: "s1",
          resumed: false,
          deliver: async () => {
            delivered++;
            // The first input starts a turn; the harness refuses everything after it.
            return delivered === 1
              ? { outcome: "prompted" as const }
              : { outcome: "rejected" as const, reason: "closed" };
          },
          abort: async () => false,
          dispose: async () => {},
        };
      },
    } as unknown as Harness;
    const lines = new Lines({
      store: mingle.store,
      harness,
      dir: () => join(current?.home as string, "lines-unit"),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: () => {},
      unanswered: () => [],
      paused: () => false,
    });
    const task = mingle.store.createLineTask({
      agentId,
      title: "Job",
      fromMessage: from,
      fromChat: chat?.id as string,
      brief: "go",
    });
    lines.start(task);
    await until(() => delivered === 1);
    // Handed something mid-turn and refused: it waits for the next turn, which is refused too.
    lines.wake(task.id, "more");
    await until(() => delivered === 2);
    events?.onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "error");
    expect(delivered).toBe(3);
    await lines.close();
  });

  it("keeps a line's session open while its background work runs, so the harness can wake it", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    let events: HarnessEvents | undefined;
    let background = 0;
    let disposed = 0;
    const inputs: string[] = [];
    const harness = {
      open: async (_options: unknown, e: HarnessEvents) => {
        events = e;
        return {
          id: "s1",
          resumed: false,
          deliver: async (text: string) => {
            e.onTurnStarted();
            if (nudged(text, () => e.onTurnEnded({ kind: "completed" }))) return { outcome: "prompted" as const };
            inputs.push(text);
            return { outcome: "prompted" as const };
          },
          background: () => background,
          abort: async () => false,
          dispose: async () => {
            disposed++;
          },
        };
      },
    } as unknown as Harness;
    const lines = new Lines({
      store: mingle.store,
      harness,
      dir: () => join(current?.home as string, "lines-unit"),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: () => {},
      unanswered: () => [],
      paused: () => false,
      settleMs: 100,
    });
    const task = mingle.store.createLineTask({
      agentId,
      title: "Job",
      fromMessage: from,
      fromChat: chat?.id as string,
      brief: "go",
    });
    lines.start(task);
    await until(() => inputs.length === 1);
    // The turn ends with a command still running in the background (a long sleep, a build).
    background = 1;
    events?.onTurnEnded({ kind: "completed" });
    await new Promise((r) => setTimeout(r, 300));
    expect(disposed).toBe(0);
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    // A follow-up meanwhile goes straight into the open session.
    lines.wake(task.id, "how is it going?");
    await until(() => inputs.length === 2);
    events?.onTurnEnded({ kind: "completed" });
    // The command ends and the harness begins a turn of its own; the line answers and rests.
    background = 0;
    events?.onTurnStarted(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(disposed).toBe(0);
    events?.onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(disposed).toBe(1);
    expect(mingle.store.taskById(task.id)?.status).toBe("in_progress");
    await lines.close();
  });

  it("closes a line whose background work ended without the harness waking it", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    let events: HarnessEvents | undefined;
    let background = 1;
    let disposed = 0;
    const harness = {
      open: async (_options: unknown, e: HarnessEvents) => {
        events = e;
        return {
          id: "s1",
          resumed: false,
          deliver: async () => {
            e.onTurnStarted();
            return { outcome: "prompted" as const };
          },
          background: () => background,
          abort: async () => false,
          dispose: async () => {
            disposed++;
          },
        };
      },
    } as unknown as Harness;
    const lines = new Lines({
      store: mingle.store,
      harness,
      dir: () => join(current?.home as string, "lines-unit"),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: () => {},
      unanswered: () => [],
      paused: () => false,
      settleMs: 100,
    });
    const task = mingle.store.createLineTask({
      agentId,
      title: "Job",
      fromMessage: from,
      fromChat: chat?.id as string,
      brief: "go",
    });
    lines.start(task);
    await until(() => events);
    events?.onTurnEnded({ kind: "completed" });
    await new Promise((r) => setTimeout(r, 200));
    expect(disposed).toBe(0);
    background = 0;
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(disposed).toBe(1);
    await lines.close();
  });

  it("keeps a line open across slow TTFT when turn_active follows background work completion (MING-140)", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    let emit: (event: Record<string, unknown>) => void = () => {};
    let disposed = 0;
    let delivered = 0;
    const rawSession = {
      id: "s-bg",
      events: (observer: (event: Record<string, unknown>) => void) => {
        emit = (event) => observer({ agentPath: [], ...event });
        return () => {};
      },
      deliver: async (input: unknown) => {
        emit({ kind: "turn_started" });
        if (nudged(input, () => emit({ kind: "turn_ended", outcome: { kind: "completed" } })))
          return { landed: "prompted" as const };
        delivered++;
        return { landed: "prompted" as const };
      },
      abort: async () => ({ kind: "accepted" as const }),
      dispose: async () => {
        disposed++;
      },
    } as unknown as Session;
    const runtime = {
      ...scriptedRuntime({ id: "pi", turn: () => {} }),
      installation: async () => ({ kind: "available", via: "bundled" }),
      session: async () => rawSession,
    } as unknown as Runtime;
    const lines = new Lines({
      store: mingle.store,
      harness: oarHarness({ require: () => runtime }),
      dir: () => join(current?.home as string, "lines-ttft"),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: () => {},
      unanswered: () => [],
      paused: () => false,
      settleMs: 100,
    });
    const task = mingle.store.createLineTask({
      agentId,
      title: "Render video",
      fromMessage: from,
      fromChat: chat?.id as string,
      brief: "render",
    });
    lines.start(task);
    await until(() => delivered === 1);
    // Turn 1 moves a long command into the background and ends.
    emit({ kind: "task_started", taskId: "bg1", taskType: "shell", background: true });
    emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    // Background command finishes: background() drops to 0 and Claude emits system/init -> turn_active
    // before the model starts returning tokens.
    emit({ kind: "task_updated", taskId: "bg1", status: "completed" });
    emit({ kind: "task_ended", taskId: "bg1", status: "completed" });
    emit({ kind: "turn_active" });
    // Wait well past settleMs with no model tokens yet (slow TTFT): the session must NOT be disposed.
    await new Promise((r) => setTimeout(r, 300));
    expect(disposed).toBe(0);
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    // Model finally replies and completes the turn: now the line rests cleanly.
    emit({ kind: "text_delta" });
    emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(disposed).toBe(1);
    await lines.close();
  });

  it("marks a line errored and notifies the main session if its harness exits unexpectedly", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    let emit: (event: Record<string, unknown>) => void = () => {};
    let delivered = 0;
    const notes: string[] = [];
    const rawSession = {
      id: "s-crash",
      events: (observer: (event: Record<string, unknown>) => void) => {
        emit = (event) => observer({ agentPath: [], ...event });
        return () => {};
      },
      deliver: async (input: unknown) => {
        emit({ kind: "turn_started" });
        if (nudged(input, () => emit({ kind: "turn_ended", outcome: { kind: "completed" } })))
          return { landed: "prompted" as const };
        delivered++;
        return { landed: "prompted" as const };
      },
      abort: async () => ({ kind: "accepted" as const }),
      dispose: async () => {},
    } as unknown as Session;
    const runtime = {
      ...scriptedRuntime({ id: "pi", turn: () => {} }),
      installation: async () => ({ kind: "available", via: "bundled" }),
      session: async () => rawSession,
    } as unknown as Runtime;
    const lines = new Lines({
      store: mingle.store,
      harness: oarHarness({ require: () => runtime }),
      dir: () => join(current?.home as string, "lines-crash"),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: (_id, body) => notes.push(body),
      unanswered: () => [],
      paused: () => false,
      settleMs: 100,
    });
    const task = mingle.store.createLineTask({
      agentId,
      title: "Job",
      fromMessage: from,
      fromChat: chat?.id as string,
      brief: "go",
    });
    lines.start(task);
    await until(() => delivered === 1);
    emit({ kind: "task_started", taskId: "bg1", taskType: "shell", background: true });
    emit({ kind: "turn_ended", outcome: { kind: "completed" } });
    // Harness crashes while background work is still running.
    emit({ kind: "exited", code: 1 });
    await until(() => mingle.store.taskById(task.id)?.lineState === "error");
    expect(mingle.store.taskById(task.id)?.lineError).toContain("exited");
    expect(notes.some((n) => n.includes(task.id))).toBe(true);
    await lines.close();
  });

  it("does not clobber a newly woken run to idle when the previous session finishes disposing", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    const disposeGate = Promise.withResolvers<void>();
    const delivered: string[] = [];
    let events: HarnessEvents | undefined;
    let opens = 0;
    const harness = {
      open: async (_options: unknown, e: HarnessEvents) => {
        const n = ++opens;
        events = e;
        return {
          id: `s${n}`,
          resumed: n > 1,
          deliver: async (input: string) => {
            e.onTurnStarted();
            if (nudged(input, () => e.onTurnEnded({ kind: "completed" }))) return { outcome: "prompted" as const };
            delivered.push(input);
            return { outcome: "prompted" as const };
          },
          abort: async () => false,
          dispose: async () => {
            if (n === 1) await disposeGate.promise;
          },
        };
      },
    } as unknown as Harness;
    const lines = new Lines({
      store: mingle.store,
      harness,
      dir: () => join(current?.home as string, "lines-race"),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: () => {},
      unanswered: () => [],
      paused: () => false,
    });
    const task = mingle.store.createLineTask({
      agentId,
      title: "Job",
      fromMessage: from,
      fromChat: chat?.id as string,
      brief: "go",
    });
    lines.start(task);
    await until(() => delivered.length === 1);
    // Turn 1 ends waiting for an answer (`task wait`) -> rest() enters letGo(), which blocks on s1.dispose().
    mingle.store.updateLine(task.id, { waitingFor: "Alice's answer" });
    events?.onTurnEnded({ kind: "completed" });
    // A follow-up arrives while s1.dispose() is still in flight, starting run 2.
    lines.wake(task.id, "follow-up");
    await until(() => delivered.length === 2);
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    // Now s1.dispose() finishes: rest() must NOT overwrite run 2's lineState to idle.
    disposeGate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    events?.onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    await lines.close();
  });

  it("delivers a rejected steered follow-up once on the next turn, not twice", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    const follow = mingle.store.insertInbound({
      chatId: chat?.id as string,
      platformId: "p-follow",
      senderId: "u1",
      senderName: "Alice",
      body: "also check safari",
      attachments: [],
      replyTo: from,
      triggers: true,
      createdAt: Date.now(),
    });
    expect(follow).toBeDefined();
    mingle.store.moveInbound([follow?.id as string], "deliver");
    const delivered: string[] = [];
    let rejectedOnce = false;
    let events: HarnessEvents | undefined;
    const harness = {
      open: async (_options: unknown, e: HarnessEvents) => {
        events = e;
        return {
          id: "s1",
          resumed: false,
          deliver: async (input: string) => {
            if (!rejectedOnce && input.includes("also check safari")) {
              rejectedOnce = true;
              return { outcome: "rejected" as const, reason: "turn ending" };
            }
            e.onTurnStarted();
            if (nudged(input, () => e.onTurnEnded({ kind: "completed" }))) return { outcome: "prompted" as const };
            delivered.push(input);
            return { outcome: "prompted" as const };
          },
          abort: async () => false,
          dispose: async () => {},
        };
      },
    } as unknown as Harness;
    const lines = new Lines({
      store: mingle.store,
      harness,
      dir: () => join(current?.home as string, "lines-steer"),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: () => {},
      unanswered: () => [],
      paused: () => false,
    });
    const task = mingle.store.createLineTask({
      agentId,
      title: "Job",
      fromMessage: from,
      fromChat: chat?.id as string,
      brief: "go",
    });
    lines.start(task);
    await until(() => delivered.length === 1);
    lines.wake(task.id, "also check safari", follow?.id);
    // Let the rejected promise settle before ending turn 1.
    await new Promise((r) => setTimeout(r, 20));
    events?.onTurnEnded({ kind: "completed" });
    await until(() => delivered.length === 2);
    expect(delivered[1]).toBe("also check safari");
    events?.onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    await lines.close();
  });

  it("starts a line over from its brief when its harness could not compact (earayu/Mingle#222)", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    const delivered: string[] = [];
    const resumes: (string | null | undefined)[] = [];
    let events: HarnessEvents | undefined;
    const harness = {
      open: async (options: { resume?: string | null }, e: HarnessEvents) => {
        events = e;
        resumes.push(options.resume);
        return {
          id: `s${resumes.length}`,
          resumed: Boolean(options.resume),
          deliver: async (input: string) => {
            e.onTurnStarted();
            if (nudged(input, () => e.onTurnEnded({ kind: "completed" }))) return { outcome: "prompted" as const };
            delivered.push(input);
            return { outcome: "prompted" as const };
          },
          abort: async () => false,
          dispose: async () => {},
        };
      },
    } as unknown as Harness;
    const logs: string[] = [];
    const lines = new Lines({
      store: mingle.store,
      harness,
      dir: () => join(current?.home as string, "lines-full"),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: () => {},
      unanswered: () => [],
      paused: () => false,
      log: (line) => logs.push(line),
    });
    const task = mingle.store.createLineTask({
      agentId,
      title: "Job",
      fromMessage: from,
      fromChat: chat?.id as string,
      brief: "go",
    });
    lines.start(task);
    await until(() => delivered.length === 1);
    events?.onCompaction?.("failed", "overflow", "Context overflow recovery failed");
    events?.onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");

    // The follow-up does not resume the full session: a fresh one starts from the brief.
    lines.wake(task.id, "also check safari");
    await until(() => delivered.length === 2);
    expect(resumes).toEqual([null, null]);
    expect(delivered[1]).toContain("go");
    expect(delivered[1]).toContain("also check safari");
    expect(logs.some((l) => l.includes("session full (compaction failed: Context overflow recovery failed)"))).toBe(
      true,
    );
    expect(mingle.store.taskById(task.id)?.sessionId).toBe("s2");

    // With room again, the next follow-up resumes it.
    events?.onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    lines.wake(task.id, "and firefox");
    await until(() => delivered.length === 3);
    expect(resumes.at(-1)).toBe("s2");
    expect(delivered[2]).toBe("and firefox");
    await lines.close();
  });

  it("guides the main session to hand off long work, and a line to stay on its task", () => {
    const main = renderManual("Alex", "", "darwin");
    expect(main).toContain("## Doing long work");
    expect(main).toContain("task run");
    const line = renderManual("Alex", "", "darwin", [], { taskId: "t9", title: "Fix login", home: "/h/alex" });
    expect(line).toContain('works on one task: t9, "Fix login"');
    expect(line).toContain("task done t9");
    expect(line).toContain("You are still Alex");
  });

  it("shows processing/done reactions and live replies for follow-ups handed to a line", async () => {
    let releaseFollowUp: () => void = () => {};
    const followUpGate = new Promise<void>((r) => {
      releaseFollowUp = r;
    });
    let task = "";
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          if (t.input.includes("[task=")) {
            task = taskOf(t.input);
            await runCli(env(t), ["message", "reply", fromOf(t.input)], "Need credentials.");
          } else {
            const id = messageIds(t.input)[0] as string;
            await followUpGate;
            await runCli(env(t), ["message", "reply", id], "Pushed image v0.2.0.");
          }
          return;
        }
        for (const id of messageIds(t.input)) {
          await runCli(env(t), ["task", "run", "Push image", "--from", id], "Build and push.");
          await runCli(env(t), ["message", "reply", id], "Started.");
        }
      },
      { live: true },
    );
    const { mingle, channel } = current;

    channel.receive({ text: "@Alex Push image" });
    const askId = await until(
      () =>
        task &&
        (channel.sent.find((m) => m.text === "Need credentials.")?.platformId ??
          channel.lives.find((l) => l.final === "Need credentials.")?.platformId),
    );
    await until(() => mingle.store.taskById(task)?.lineState === "idle");

    const follow = channel.receive({ text: "@Alex use this token", replyTo: askId });
    await until(() => channel.reactions.includes(`${follow.platformId}:processing`));
    const live = await until(() => channel.lives.find((l) => l.replyTo === follow.platformId));
    expect(live.updates[0]).toBe("**Thinking…**");

    releaseFollowUp();
    await until(() => live.final === "Pushed image v0.2.0.");
    await until(() => channel.reactions.includes(`${follow.platformId}:done`));
    expect(channel.reactions.filter((r) => r.startsWith(`${follow.platformId}:`))).toEqual([
      `${follow.platformId}:processing`,
      `${follow.platformId}:done`,
    ]);
  });

  it("launches a line on an overridden --harness without leaking agent.model, persists it, survives resume, and prints [codex]", async () => {
    const opens: { harness: string; model: string | null; resume: string | null; isLine: boolean }[] = [];
    let runOutput = "";
    let taskId = "";
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          if (t.input.includes("[task=")) {
            taskId = taskOf(t.input);
            await runCli(env(t), ["message", "reply", fromOf(t.input)], "First pass done.");
          } else {
            const id = messageIds(t.input)[0] as string;
            await runCli(env(t), ["message", "reply", id], "Resume pass done.");
          }
          return;
        }
        for (const id of messageIds(t.input)) {
          const res = await runCli(
            env(t),
            ["task", "run", "Refactor API", "--from", id, "--harness", "codex"],
            "Split routes cleanly.",
          );
          expect(res.code).toBe(0);
          runOutput = res.stdout;
          await runCli(env(t), ["message", "reply", id], "On it.");
        }
      },
      {
        harness: "scripted",
        model: "main-model",
        wrap: (base) => ({
          ...base,
          available: async () => [
            ...(await base.available()).filter((h) => h.id !== "codex"),
            { id: "codex", name: "Codex" },
          ],
          open: (options: OpenOptions, events: HarnessEvents) => {
            opens.push({
              harness: options.harness,
              model: options.model ?? null,
              resume: options.resume ?? null,
              isLine: /[\\/]lines[\\/]/.test(options.cwd),
            });
            return base.open(options, events);
          },
        }),
      },
    );
    const { mingle, channel, agentId } = current;

    channel.receive({ text: "@Alex Refactor the API" });
    await until(() => taskId && channel.sent.some((m) => m.text === "First pass done."));
    await until(() => mingle.store.task(agentId, taskId)?.lineState === "idle");

    expect(runOutput).toContain(`started ${taskId} [codex]: Refactor API`);
    const frontOpen = opens.find((o) => !o.isLine);
    expect(frontOpen).toMatchObject({ harness: "scripted", model: "main-model" });
    const lineOpens = opens.filter((o) => o.isLine);
    expect(lineOpens).toHaveLength(1);
    expect(lineOpens[0]).toEqual({ harness: "codex", model: null, resume: null, isLine: true });

    const stored = mingle.store.task(agentId, taskId);
    expect(stored?.lineHarness).toBe("codex");
    expect(stored?.lineModel).toBeUndefined();
    expect(stored?.sessionId).toBeTruthy();

    // Follow-up resumes the same line on codex with model still null.
    const firstReply = channel.sent.find((m) => m.text === "First pass done.");
    channel.receive({ text: "Also handle edge case", replyTo: firstReply?.platformId as string });
    await until(() => channel.sent.some((m) => m.text === "Resume pass done."));
    const resumedOpens = opens.filter((o) => o.isLine);
    expect(resumedOpens).toHaveLength(2);
    expect(resumedOpens[1]).toEqual({
      harness: "codex",
      model: null,
      resume: stored?.sessionId as string,
      isLine: true,
    });
  });

  it("passes an explicit --model override when launching a line", async () => {
    const lineOpens: { harness: string; model: string | null }[] = [];
    let taskId = "";
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          taskId = taskOf(t.input);
          await runCli(env(t), ["message", "reply", fromOf(t.input)], "Audit done.");
          return;
        }
        for (const id of messageIds(t.input)) {
          const res = await runCli(
            env(t),
            ["task", "run", "Deep audit", "--from", id, "--harness", "codex", "--model", "gpt-6.3-astra"],
            "Check security.",
          );
          expect(res.code).toBe(0);
        }
      },
      {
        harness: "scripted",
        model: "main-model",
        wrap: (base) => ({
          ...base,
          available: async () => [
            ...(await base.available()).filter((h) => h.id !== "codex"),
            { id: "codex", name: "Codex" },
          ],
          open: (options: OpenOptions, events: HarnessEvents) => {
            if (/[\\/]lines[\\/]/.test(options.cwd)) {
              lineOpens.push({ harness: options.harness, model: options.model ?? null });
            }
            return base.open(options, events);
          },
        }),
      },
    );
    const { mingle, channel, agentId } = current;

    channel.receive({ text: "@Alex run a deep audit" });
    await until(() => taskId && channel.sent.some((m) => m.text === "Audit done."));

    expect(lineOpens).toEqual([{ harness: "codex", model: "gpt-6.3-astra" }]);
    const stored = mingle.store.task(agentId, taskId);
    expect(stored?.lineHarness).toBe("codex");
    expect(stored?.lineModel).toBe("gpt-6.3-astra");
  });

  it("rejects an unavailable --harness with harness_unavailable without creating a task", async () => {
    let result: { code: number; stdout: string; stderr: string } | undefined;
    current = await rig(
      async (t) => {
        if (isLine(t)) return;
        for (const id of messageIds(t.input)) {
          result = await runCli(
            env(t),
            ["task", "run", "Invalid harness job", "--from", id, "--harness", "unknown-harness"],
            "Try running.",
          );
        }
      },
      {
        wrap: (base) => ({
          ...base,
          available: async () => [{ id: "scripted", name: "scripted" }],
        }),
      },
    );
    const { mingle, channel, agentId } = current;

    channel.receive({ text: "@Alex run on unknown harness" });
    const res = await until(() => result);

    expect(res.code).not.toBe(0);
    expect(res.stderr + res.stdout).toContain("harness_unavailable");
    expect(mingle.store.tasks(agentId, true)).toHaveLength(0);
  });

  it("retains line_harness / line_model across Store re-opens without bumping PRAGMA user_version", () => {
    const dir = mkdtempSync(join(tmpdir(), "mingle-store-reopen-"));
    try {
      const dbPath = join(dir, "mingle.db");
      const store1 = new Store(dbPath);
      const version1 = Number(
        (store1.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      );
      expect(version1).toBeGreaterThanOrEqual(47);
      const agent = store1.createAgent({ name: "Alex", slug: "alex", harness: "antigravity", model: "gemini-pro" });
      const conn = store1.createConnection({ agentId: agent.id, platform: "telegram", secretRef: "s1" });
      const chat = store1.upsertChat({ connectionId: conn.id, platformId: "-100", kind: "group", name: "Team" });
      const msg = store1.insertInbound({
        chatId: chat.id,
        platformId: "p1",
        senderId: "u1",
        senderName: "Alice",
        body: "Run audit",
        attachments: [],
        replyTo: null,
        triggers: true,
        createdAt: Date.now(),
      });
      expect(msg).toBeDefined();
      const created = store1.createLineTask({
        agentId: agent.id,
        title: "Persist override",
        fromMessage: msg?.id as string,
        fromChat: chat.id,
        brief: "Check persistence.",
        lineHarness: "codex",
        lineModel: "gpt-6.3-astra",
      });
      expect(created.lineHarness).toBe("codex");
      expect(created.lineModel).toBe("gpt-6.3-astra");
      store1.close();

      const store2 = new Store(dbPath);
      const version2 = Number(
        (store2.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      );
      expect(version2).toBe(version1);
      const reloaded = store2.task(agent.id, created.id);
      expect(reloaded?.lineHarness).toBe("codex");
      expect(reloaded?.lineModel).toBe("gpt-6.3-astra");
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands a reply to a progress card, or to the agent's acknowledgement, to the line it is about (MING-301)", async () => {
    const front: string[] = [];
    const line: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let task = "";
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          line.push(t.input);
          if (t.input.includes("[task=")) {
            task = taskOf(t.input);
            await runCli(env(t), ["message", "reply", fromOf(t.input)], "Need credentials.");
          } else if (t.input.includes("use this token")) {
            // Waits on something outside, its progress card still open.
            await gate;
            await runCli(env(t), ["message", "reply", messageIds(t.input)[0] as string], "Pushed.");
          } else await runCli(env(t), ["message", "reply", messageIds(t.input)[0] as string], "Noted.");
          return;
        }
        front.push(t.input);
        for (const id of messageIds(t.input)) {
          await runCli(env(t), ["task", "run", "Push image", "--from", id], "Build and push.");
          await runCli(env(t), ["message", "reply", id], "Started.");
        }
      },
      { live: true },
    );
    const { mingle, channel, agentId } = current;
    const dm = { platformId: "dm-u1", kind: "dm" as const, name: "Zhang San" };

    channel.receive({ chat: dm, text: "Push image" });
    const askId = await until(
      () =>
        task &&
        (channel.sent.find((m) => m.text === "Need credentials.")?.platformId ??
          channel.lives.find((l) => l.final === "Need credentials.")?.platformId),
    );
    await until(() => mingle.store.taskById(task)?.lineState === "idle" && !mingle.runtime(agentId)?.busy);
    const fronted = front.length;

    // A follow-up goes to the line, which shows its progress in a card of its own while it waits.
    const follow = channel.receive({ chat: dm, text: "use this token", replyTo: askId });
    const card = await until(() => channel.lives.find((l) => l.replyTo === follow.platformId));
    await until(() => line.some((i) => i.includes("use this token")));

    // A reply to that card while it still shows progress: Mingle never stored it, yet it reaches the line.
    const objection = channel.receive({
      chat: dm,
      text: "I object, are you still on the permissions?",
      replyTo: card.platformId,
    });
    const chat = mingle.store.agentChats(agentId).find((c) => c.platformId === dm.platformId);
    const stored = await until(() => chat && mingle.store.messageByPlatformId(chat.id, objection.platformId));
    await until(() => mingle.store.message(stored.id)?.lineTaskId === task);
    release();
    await until(() => card.final === "Pushed.");
    await until(() => line.some((i) => i.includes("I object")));

    // The main session's acknowledgement (in the card or as a message of its own) belongs to no line:
    // a reply to it, once the line is done waiting, wakes that line again rather than the main session.
    const started = await until(
      () =>
        channel.lives.find((l) => l.final === "Started.")?.platformId ??
        channel.sent.find((m) => m.text === "Started.")?.platformId,
    );
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    channel.receive({ chat: dm, text: "and tag it latest", replyTo: started });
    await until(() => line.some((i) => i.includes("and tag it latest")));
    expect(front.slice(fronted).join("\n")).not.toMatch(/I object|and tag it latest/);
  });

  it("hands a reply deeper in a direct chat's reply thread to the line its root started (MING-301)", async () => {
    const front: string[] = [];
    const line: string[] = [];
    let task = "";
    current = await rig(async (t) => {
      if (isLine(t)) {
        line.push(t.input);
        if (t.input.includes("[task=")) {
          task = taskOf(t.input);
          await runCli(env(t), ["task", "done", task], "Done.");
        } else await runCli(env(t), ["message", "reply", messageIds(t.input)[0] as string], "Got it.");
        return;
      }
      front.push(t.input);
      for (const id of messageIds(t.input)) {
        if (t.input.includes("Push image")) {
          await runCli(env(t), ["task", "run", "Push image", "--from", id], "Build and push.");
        }
        await runCli(env(t), ["message", "reply", id], "OK.");
      }
    });
    const { mingle, channel, agentId } = current;
    const dm = { platformId: "dm-u1", kind: "dm" as const, name: "Zhang San" };

    const root = channel.receive({ chat: dm, text: "Push image" });
    await until(() => task && mingle.store.task(agentId, task)?.status === "done" && !mingle.runtime(agentId)?.busy);
    // Something unrelated in the same chat, answered by the main session.
    const aside = channel.receive({ chat: dm, text: "what's the weather?" });
    await until(() => front.some((i) => i.includes("weather")) && !mingle.runtime(agentId)?.busy);

    // In the root's thread, replying to a message that is not the line's own (Feishu's parent_id),
    // and to one Mingle never saw: the thread's root still names the work.
    channel.receive({
      chat: dm,
      text: "the push failed again",
      replyTo: aside.platformId,
      threadRootId: root.platformId,
    });
    await until(() => line.some((i) => i.includes("the push failed again")));
    channel.receive({ chat: dm, text: "still failing", replyTo: "unknown-1", threadRootId: root.platformId });
    await until(() => line.some((i) => i.includes("still failing")));
    expect(mingle.store.task(agentId, task)?.status).toBe("in_progress");
    expect(front.join("\n")).not.toMatch(/push failed again|still failing/);
  });

  it("auto-retries a line on transient location/network failures with backoff, then fails once retries exhaust", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex run job" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const fromMessage = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;

    const notes: string[] = [];
    const logs: string[] = [];
    const delivered: string[] = [];
    let events: HarnessEvents | undefined;
    const harness: Harness = {
      available: async () => [],
      open: async (_o, e) => {
        events = e;
        return {
          id: "s-retry",
          resumed: true,
          deliver: async (text) => {
            delivered.push(text);
            return { outcome: "prompted" };
          },
          abort: async () => false,
          dispose: async () => {},
        };
      },
    };
    const lines = new Lines({
      store: mingle.store,
      harness,
      dir: (_a, t) => join(current?.home as string, "lines-retry", t.id),
      manual: () => "",
      env: () => ({}),
      agentEnv: () => undefined,
      note: (_a, body) => notes.push(body),
      unanswered: () => [],
      paused: () => false,
      log: (l) => logs.push(l),
      transientRetryMs: [15, 25],
    });

    const task = mingle.store.createLineTask({
      agentId,
      title: "Flaky network job",
      fromMessage,
      fromChat: chat?.id as string,
      brief: "do work",
    });
    lines.start(task);
    await until(() => delivered.length === 1);

    // 1st transient location failure -> auto-retries after backoff
    const locErr = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
    events?.onTurnEnded({ kind: "failed", failure: "unknown", reason: locErr });
    await until(() => delivered.length === 2);
    expect(delivered[1]).toContain("自动续跑（第 1/2 次）");
    expect(notes).toHaveLength(0);

    // 2nd transient network failure -> auto-retries after backoff
    events?.onTurnEnded({ kind: "failed", failure: "provider", reason: "read ECONNRESET" });
    await until(() => delivered.length === 3);
    expect(delivered[2]).toContain("自动续跑（第 2/2 次）");
    expect(notes).toHaveLength(0);

    // 3rd transient failure exceeds 2-retry budget -> falls through to error & notifies main
    events?.onTurnEnded({ kind: "failed", failure: "unknown", reason: locErr });
    await until(() => mingle.store.taskById(task.id)?.lineState === "error");
    expect(mingle.store.taskById(task.id)?.lineError).toContain("User location is not supported");
    expect(notes.some((n) => n.includes(task.id))).toBe(true);
    expect(logs.filter((l) => l.includes("retrying in"))).toHaveLength(2);
    await lines.close();
  });
});

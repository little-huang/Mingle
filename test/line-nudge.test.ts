import { join } from "node:path";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import { LINE_NUDGES, Lines } from "../src/core/lines.ts";
import { renderManual } from "../src/core/manual.ts";
import type { Harness, HarnessEvents } from "../src/harness/harness.ts";
import { messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

/**
 * A line that says "On it" and ends its turn is told to carry on; one that asked someone says what
 * it waits for; one that stops short anyway rests as paused, and the owner can continue it
 * (docs/spec.md 4.13 "等回复与已暂停", MING-302).
 */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const env = (t: ScriptedTurn) => t.options.env as Record<string, string>;
const isLine = (t: ScriptedTurn) => /[\\/]lines[\\/]/.test(String(t.options.cwd));
const fromOf = (input: string) => input.match(/\[task=t\w+ from=(m\w+)/)?.[1] as string;
const taskOf = (input: string) => input.match(/\[task=(t\w+)/)?.[1] as string;
const NUDGE = "[mingle] Your turn ended";
/** A command the line runs as a tool call, as a real harness reports it: the turn is not empty. */
const sh = (t: ScriptedTurn, args: string[], stdin?: string) =>
  t.tool("Bash", `"$MINGLE_CLI" ${args.join(" ")}`, () => runCli(env(t), args, stdin));

/** The main session hands "Build the CRM" to a line and acknowledges it. */
async function handOff(t: ScriptedTurn): Promise<void> {
  for (const id of messageIds(t.input)) {
    await runCli(env(t), ["task", "run", "Build the CRM", "--from", id], "Create the CRM base, then report.");
    await runCli(env(t), ["message", "reply", id], "On it.");
  }
}

describe("a line that stops short", () => {
  it("is told to carry on when it says it is on it and ends its turn, and finishes", async () => {
    const line: string[] = [];
    let task = "";
    current = await rig(async (t) => {
      if (!isLine(t)) return handOff(t);
      line.push(t.input);
      if (t.input.includes("[task=")) {
        task = taskOf(t.input);
        // What the main session does, wrongly done here: say it is on it, and end the turn.
        await sh(t, ["message", "reply", fromOf(t.input)], "Got it, creating the CRM base now.");
        return;
      }
      if (t.input.includes(NUDGE)) {
        await sh(t, ["message", "reply", fromOf(line[0] as string)], "The CRM base is ready.");
        await sh(t, ["task", "done", task], "Created the CRM base.");
      }
    });
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex build the CRM" });
    await until(() => task && mingle.store.task(agentId, task)?.status === "done");
    expect(line).toHaveLength(2);
    expect(line[1]).toContain(`task ${task} is still in progress`);
    expect(line[1]).toContain('task wait "<who you are waiting for, and for what>"');
    expect(channel.sent.map((m) => m.text)).toContain("The CRM base is ready.");
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    // Done, not nudged again.
    await new Promise((r) => setTimeout(r, 100));
    expect(line).toHaveLength(2);
  });

  it("rests as paused, not waiting for a reply, when it stops short again; the owner continues it", async () => {
    const line: string[] = [];
    let task = "";
    let mainEnv: Record<string, string> = {};
    current = await rig(async (t) => {
      if (!isLine(t)) {
        mainEnv = env(t);
        return handOff(t);
      }
      line.push(t.input);
      if (t.input.includes("[task=")) {
        task = taskOf(t.input);
        await sh(t, ["message", "reply", fromOf(t.input)], "Got it, creating the CRM base now.");
        return;
      }
      // Told to carry on, it only talks and ends its turn again.
      t.say("I'll get to it.");
    });
    const { channel, mingle, agentId, admin } = current;
    channel.receive({ text: "@Alex build the CRM" });
    await until(() => task && line.length === 2);
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    // One nudge for a turn that did nothing: no loop.
    await new Promise((r) => setTimeout(r, 150));
    expect(line).toHaveLength(2);
    expect(mingle.store.taskById(task)).toMatchObject({ status: "in_progress", waitingFor: null });

    const path = `/v1/admin/agents/${agentId}/tasks/${task}`;
    expect((await admin("GET", path)).json).toMatchObject({ line: "paused", waitingFor: null });
    const work = (await admin("GET", `/v1/admin/agents/${agentId}/work`)).json as {
      tasks: { id: string; line: string }[];
    };
    expect(work.tasks.find((x) => x.id === task)?.line).toBe("paused");
    // The agent sees it the same way.
    expect((await runCli(mainEnv, ["task", "show", task])).stdout).toContain(`mingle task continue ${task}`);

    // "Continue" wakes it where it stopped.
    expect((await admin("POST", `${path}/continue`)).status).toBe(200);
    await until(() => line.length === 3);
    expect(line[2]).toContain("asked you from the console to continue");
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    // The agent can do the same from its session.
    const before = line.length;
    const continued = await runCli(mainEnv, ["task", "continue", task]);
    expect(continued.stderr).toBe("");
    await until(() => line.length > before);

    // Finished work has nothing to continue.
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    mingle.store.setTaskStatus(agentId, task, "done");
    expect((await admin("POST", `${path}/continue`)).json).toMatchObject({ error: "task_not_paused" });
  });

  it("is not nudged after task wait, shows what it waits for, and forgets it once answered", async () => {
    const line: string[] = [];
    let task = "";
    let mainEnv: Record<string, string> = {};
    let asked = "";
    current = await rig(async (t) => {
      if (!isLine(t)) {
        mainEnv = env(t);
        return handOff(t);
      }
      line.push(t.input);
      if (t.input.includes("[task=")) {
        task = taskOf(t.input);
        await sh(t, ["message", "send"], "Sam, please approve the 43 app permissions and tell me when done.");
        await sh(t, ["task", "wait", "Sam to approve the 43 app permissions"]);
        return;
      }
      if (t.input.includes("done")) {
        asked = String(mingle.store.taskById(task)?.waitingFor);
        await sh(t, ["task", "done", task], "Permissions approved; CRM created.");
      }
    });
    const { channel, mingle, agentId, admin } = current;
    channel.receive({ text: "@Alex build the CRM" });
    await until(() => task && mingle.store.taskById(task)?.lineState === "idle");
    await new Promise((r) => setTimeout(r, 150));
    expect(line).toHaveLength(1);
    expect(mingle.store.taskById(task)?.waitingFor).toBe("Sam to approve the 43 app permissions");
    expect((await admin("GET", `/v1/admin/agents/${agentId}/tasks/${task}`)).json).toMatchObject({
      line: "waiting",
      waitingFor: "Sam to approve the 43 app permissions",
    });
    expect((await runCli(mainEnv, ["task", "show", task])).stdout).toContain(
      "waiting for: Sam to approve the 43 app permissions",
    );
    expect((await runCli(mainEnv, ["whoami"])).stdout).toContain("waiting (Sam to approve the 43 app permissions)");
    // Only a line waits like this.
    const refused = await runCli(mainEnv, ["task", "wait", "something"]);
    expect(refused.stderr).toContain("line_only");

    // The answer wakes it: what it waited for is cleared as it starts.
    const question = channel.sent.find((m) => m.text?.startsWith("Sam, please approve"));
    channel.receive({ text: "done", replyTo: question?.platformId as string });
    await until(() => mingle.store.taskById(task)?.status === "done");
    expect(asked).toBe("null");
    expect(mingle.store.taskById(task)?.waitingFor).toBeNull();
  });

  it("is told to carry on a second time only after a turn that did real work", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    let events: HarnessEvents | undefined;
    const inputs: string[] = [];
    const harness = {
      open: async (_options: unknown, e: HarnessEvents) => {
        events = e;
        return {
          id: "s1",
          resumed: false,
          deliver: async (input: string) => {
            inputs.push(input);
            e.onTurnStarted();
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
      dir: () => join(current?.home as string, "lines-nudge"),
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
    await until(() => inputs.length === 1);
    events?.onTurnEnded({ kind: "completed" });
    await until(() => inputs.length === 2);
    // The nudged turn works (a tool call) but stops short again: one more nudge.
    events?.onAction?.("Bash", JSON.stringify({ command: "lark base create" }));
    events?.onTurnEnded({ kind: "completed" });
    await until(() => inputs.length === 3);
    expect(LINE_NUDGES).toBe(2);
    events?.onAction?.("Bash", JSON.stringify({ command: "lark table create" }));
    events?.onTurnEnded({ kind: "completed" });
    // That was the last: it rests as paused.
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(inputs).toHaveLength(3);

    // A follow-up gives it nudges again; a failed turn or an empty one is never nudged.
    lines.wake(task.id, "any news?");
    await until(() => inputs.length === 4);
    events?.onTurnEnded({ kind: "completed", empty: true });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(inputs).toHaveLength(4);
    await lines.close();
  });

  it("tells a line to keep working until done, and to say what it waits for before it stops", () => {
    const guide = renderManual("Alex", "", "darwin", [], { taskId: "t9", title: "Build the CRM", home: "/h" });
    expect(guide).toContain("Keep working until the task is done.");
    expect(guide).toContain('task wait "<who you wait for, and for what>"');
  });
});

import { join } from "node:path";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import { Lines, redact } from "../src/core/lines.ts";
import type { Harness, HarnessEvents } from "../src/harness/harness.ts";
import { TASK_ACTIONS } from "../src/store/store.ts";
import { messageIds, nudged, type Rig, rig, runCli, until } from "./helpers.ts";

/** A task in full, from the console (docs/spec.md 4.13 "任务详情"): steps, notes, and trying again. */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

/** A secret with a quote and a backslash in it: JSON escapes both. */
const QUOTED_SECRET = 'pa"ss\\word42';
const env = (t: ScriptedTurn) => t.options.env as Record<string, string>;
const isLine = (t: ScriptedTurn) => /[\\/]lines[\\/]/.test(String(t.options.cwd));
const fromOf = (input: string) => input.match(/\[task=t\w+ from=(m\w+)/)?.[1] as string;

describe("task steps", () => {
  it("keeps the latest steps of a line with the task, in one line each and without secrets", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex hi" });
    await until(() => mingle.store.agentChats(agentId).length > 0);
    const chat = mingle.store.agentChats(agentId)[0];
    const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
    let events: HarnessEvents | undefined;
    const harness = {
      open: async (_options: unknown, e: HarnessEvents) => {
        events = e;
        return {
          id: "s1",
          resumed: false,
          deliver: async (input: string) => {
            e.onTurnStarted();
            nudged(input, () => e.onTurnEnded({ kind: "completed" }));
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
      dir: () => join(current?.home as string, "lines-unit"),
      manual: () => "",
      env: () => ({ MINGLE_TOKEN: "line-token-abcdef", MINGLE_API: "http://127.0.0.1:7000" }),
      agentEnv: async () => ({ GITHUB_TOKEN: "ghp_supersecretvalue", DB_PASSWORD: QUOTED_SECRET }),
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
    const updatedAt = () => mingle.store.taskById(task.id)?.updatedAt;
    lines.start(task);
    await until(() => events !== undefined && lines.live(task.id) === undefined);

    // What it does this moment shows while the turn is under way: the tool, before it finishes.
    events?.onActivity("tool", "Bash");
    expect(lines.live(task.id)).toMatchObject({ kind: "tool", tool: "Bash" });
    const before = updatedAt();
    events?.onAction?.(
      "Bash",
      JSON.stringify({
        command:
          "curl -H 'Authorization: token ghp_supersecretvalue' http://127.0.0.1:7000/v1 --token line-token-abcdef",
      }),
    );
    expect(lines.live(task.id)).toBeUndefined();
    const [first] = mingle.store.taskActions(task.id);
    expect(first).toMatchObject({ tool: "Bash" });
    // The owner's variables and the line's token are taken out; Mingle's own address is not a secret.
    expect(first?.detail).not.toContain("ghp_supersecretvalue");
    expect(first?.detail).not.toContain("line-token-abcdef");
    expect(first?.detail).toContain("token ••••");
    expect(first?.detail).toContain("http://127.0.0.1:7000/v1");
    // Steps say nothing about the task's state.
    expect(updatedAt()).toBe(before);

    // A value with quotes or a line break in it is escaped in the JSON; it is still taken out.
    events?.onAction?.("Bash", JSON.stringify({ command: `echo '${QUOTED_SECRET}'` }));
    expect(mingle.store.taskActions(task.id).at(-1)?.detail).toBe("echo '••••'");

    // A long input is cut to one short line.
    events?.onAction?.("Read", JSON.stringify({ file_path: `/src/${"a".repeat(400)}.ts` }));
    const long = mingle.store.taskActions(task.id).at(-1)?.detail ?? "";
    expect([...long].length).toBeLessThanOrEqual(161);
    expect(long.endsWith("…")).toBe(true);

    // Only the latest are kept.
    for (let i = 0; i < TASK_ACTIONS + 5; i++) events?.onAction?.("Grep", JSON.stringify({ pattern: `step ${i}` }));
    const kept = mingle.store.taskActions(task.id);
    expect(kept).toHaveLength(TASK_ACTIONS);
    expect(kept[0]?.detail).toBe("step 5");
    expect(kept.at(-1)?.detail).toBe(`step ${TASK_ACTIONS + 4}`);

    events?.onActivity("thinking");
    expect(lines.live(task.id)).toMatchObject({ kind: "thinking" });
    events?.onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(lines.live(task.id)).toBeUndefined();
    await lines.close();
    // Kept in the store: a finished task, or one after a restart, still has them.
    expect(mingle.store.taskActions(task.id)).toHaveLength(TASK_ACTIONS);
  });

  it("takes out only values long enough to be secrets", () => {
    expect(redact("echo abc && echo supersecret", ["abc", "supersecret"])).toBe("echo abc && echo ••••");
  });
});

describe("task page", () => {
  it("shows a task in full, takes the owner's notes into its line, and starts failed work again", async () => {
    const lineInputs: string[] = [];
    const mainInputs: string[] = [];
    let mainEnv: Record<string, string> = {};
    current = await rig(async (t) => {
      if (isLine(t)) {
        lineInputs.push(t.input);
        if (t.input.includes("[task=")) await runCli(env(t), ["message", "reply", fromOf(t.input)], "Found it: PR #3.");
        return;
      }
      mainInputs.push(t.input);
      mainEnv = env(t);
      for (const id of messageIds(t.input)) {
        await runCli(env(t), ["task", "run", "Fix the login", "--from", id], "Safari only. Open a PR.");
        await runCli(env(t), ["message", "reply", id], "On it.");
      }
    });
    const { channel, mingle, agentId, admin } = current;
    channel.receive({ text: "@Alex Fix the login on Safari" });
    await until(() => channel.sent.some((m) => m.text === "Found it: PR #3."));
    const task = mingle.store.tasks(agentId, true)[0];
    if (!task) throw new Error("no task");
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    mingle.store.addTaskAction(task.id, { at: Date.now(), tool: "WebSearch", detail: "safari login button" });

    const path = `/v1/admin/agents/${agentId}/tasks/${task.id}`;
    const detail = (await admin("GET", path)).json as Record<string, unknown> & {
      source: { body: string; sender: string } | null;
      messages: { body: string; direction: string }[];
      actions: { tool: string }[];
    };
    expect(detail).toMatchObject({
      id: task.id,
      title: "Fix the login",
      // It answered without finishing or saying what it waits for: paused, not waiting for a reply.
      line: "paused",
      waitingFor: null,
      brief: "Safari only. Open a PR.",
    });
    expect(detail.source).toMatchObject({ body: "@Alex Fix the login on Safari", sender: "Zhang San" });
    // What its line said; the main session's acknowledgement is not the task's.
    expect(detail.messages.map((m) => m.body)).toEqual(["Found it: PR #3."]);
    expect(detail.actions).toEqual([expect.objectContaining({ tool: "WebSearch" })]);
    expect(detail.live).toBeNull();
    expect((await admin("GET", `/v1/admin/agents/${agentId}/tasks/tnope`)).status).toBe(404);

    // The owner adds a note: it reaches the line, kept with the task, and the main session is not woken.
    const mainTurns = mainInputs.length;
    const told = await admin("POST", `${path}/tell`, { text: "Prefer a small patch." });
    expect(told.status).toBe(200);
    await until(() => lineInputs.some((i) => i.includes("Prefer a small patch.")));
    expect(lineInputs.at(-1)).toContain("[mingle] The owner adds this from the console:");
    expect(mainInputs).toHaveLength(mainTurns);
    expect(((await admin("GET", path)).json as { tells: { text: string }[] }).tells).toEqual([
      expect.objectContaining({ text: "Prefer a small patch." }),
    ]);
    expect((await admin("POST", `${path}/tell`, { text: "  " })).json).toMatchObject({ error: "text_required" });
    expect((await admin("POST", `${path}/tell`, { text: "x".repeat(4001) })).json).toMatchObject({
      error: "text_too_long",
    });
    const note = mingle.store.createTask({ agentId, title: "Book the hut", fromMessage: null, fromChat: null });
    expect(
      (await admin("POST", `/v1/admin/agents/${agentId}/tasks/${note.id}/tell`, { text: "hi" })).json,
    ).toMatchObject({ error: "task_no_line" });

    // Work that stopped with an error starts again from where it was.
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect((await admin("POST", `${path}/retry`)).json).toMatchObject({ error: "task_not_failed" });
    mingle.store.updateLine(task.id, { lineState: "error", lineError: "the harness refused the input" });
    const retried = lineInputs.length;
    expect((await admin("POST", `${path}/retry`)).status).toBe(200);
    await until(() => lineInputs.length > retried);
    expect(lineInputs.at(-1)).toContain("try this task again");
    expect(lineInputs.at(-1)).toContain("the harness refused the input");
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");

    // The agent reads it the same way from its own session (docs/spec.md 5.3).
    const shown = await runCli(mainEnv, ["task", "show", task.id]);
    expect(shown.stderr).toBe("");
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("Fix the login");
    expect(shown.stdout).toContain("WebSearch: safari login button");
    expect(shown.stdout).toContain("owner (console): Prefer a small patch.");
    expect((await runCli(mainEnv, ["task", "retry", task.id])).stderr).toContain("task_not_failed");

    // Stopped work takes no more notes.
    await admin("POST", `${path}/close`);
    expect((await admin("POST", `${path}/tell`, { text: "more" })).json).toMatchObject({ error: "task_stopped" });
  });
});

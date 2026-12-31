import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { Failure, Harness } from "../src/harness/harness.ts";
import { CLI_ENTRY, messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

/**
 * Switching an agent's model mid-session (docs/spec.md 4.11): the next message runs on the new
 * model in the same harness session, and a turn already under way is never interrupted.
 */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

interface OpenCall {
  model: string | undefined;
  resume: string | undefined;
}

/** Record the options every harness session opens with, over the rig's scripted runtime. */
const recordingHarness = (opens: OpenCall[]): ((h: Harness) => Harness) => {
  return (h) => ({
    ...h,
    open: async (options, events) => {
      opens.push({ model: options.model ?? undefined, resume: options.resume ?? undefined });
      return h.open(options, events);
    },
  });
};

/** The owner's CLI, run outside any agent session, against the rig's Mingle. */
function adminCli(r: Rig, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  writeFileSync(join(r.home, "runtime.json"), JSON.stringify({ url: r.url, adminToken: r.mingle.adminToken }));
  const clean = { ...process.env };
  delete clean.MINGLE_TOKEN;
  delete clean.MINGLE_API;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_ENTRY, ...args],
      { env: { ...clean, MINGLE_HOME: r.home } },
      (error, stdout, stderr) =>
        resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

describe("switching an agent's model mid-session", () => {
  it("switches from the CLI, keeps the session, and returns to the harness default", async () => {
    const opens: OpenCall[] = [];
    const models: (string | undefined)[] = [];
    current = await rig(
      async (t) => {
        models.push(t.options.model);
        for (const id of messageIds(t.input))
          await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "ok");
      },
      { wrap: recordingHarness(opens) },
    );
    const r = current;
    await until(() => r.mingle.store.agent(r.agentId)?.sessionId);
    const original = r.mingle.store.agent(r.agentId)?.sessionId;
    const slug = r.mingle.store.agent(r.agentId)?.slug as string;

    const switched = await adminCli(r, ["agent", "model", slug, "sonnet"]);
    expect(switched.code, switched.stderr).toBe(0);
    expect(switched.stdout).toContain("model set to sonnet");
    expect(r.mingle.store.agent(r.agentId)?.model).toBe("sonnet");
    expect(r.mingle.store.agent(r.agentId)?.sessionId).toBe(original);
    expect(opens).toHaveLength(2);
    expect(opens[1]).toEqual({ model: "sonnet", resume: original });

    r.channel.receive({ text: "hello" });
    await until(() => models.length === 1);
    expect(models[0]).toBe("sonnet");
    await until(() => r.mingle.store.agent(r.agentId)?.status === "idle");
    expect(opens).toHaveLength(2); // the next turn reused the reopened session

    const reset = await adminCli(r, ["agent", "model", slug, "default"]);
    expect(reset.code, reset.stderr).toBe(0);
    expect(reset.stdout).toContain("harness default");
    expect(r.mingle.store.agent(r.agentId)?.model).toBeNull();
    expect(opens).toHaveLength(3);
    expect(opens[2]).toEqual({ model: undefined, resume: original });

    r.channel.receive({ text: "again" });
    await until(() => models.length === 2);
    expect(models[1]).toBeUndefined();

    const missing = await adminCli(r, ["agent", "model", slug]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("model_required");
  });

  it("does not interrupt a running turn and applies the last change from the next message", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const opens: OpenCall[] = [];
    const models: (string | undefined)[] = [];
    current = await rig(
      async (t) => {
        models.push(t.options.model);
        if (models.length === 1) {
          started.resolve();
          await release.promise;
        }
        for (const id of messageIds(t.input))
          await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "ok");
      },
      { wrap: recordingHarness(opens) },
    );
    const { mingle, agentId, channel, admin } = current;
    await until(() => mingle.store.agent(agentId)?.sessionId);
    const original = mingle.store.agent(agentId)?.sessionId;

    channel.receive({ text: "first" });
    await started.promise;
    // Two changes while the turn is running: the turn is left alone and only one reopen follows.
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { model: "sonnet" })).status).toBe(200);
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { model: "opus" })).status).toBe(200);
    expect(mingle.store.agent(agentId)?.model).toBe("opus");
    expect(mingle.store.agent(agentId)?.status).toBe("thinking");
    expect(opens).toHaveLength(1);

    release.resolve();
    await until(() => channel.sent.length === 1);
    await until(() => opens.length === 2);
    expect(opens[1]).toEqual({ model: "opus", resume: original });

    channel.receive({ text: "second" });
    await until(() => models.length === 2);
    expect(models).toEqual([undefined, "opus"]);
    expect(mingle.store.agent(agentId)?.sessionId).toBe(original);
  });

  it("saves the model of a paused agent and opens the same session with it on resume", async () => {
    const opens: OpenCall[] = [];
    const models: (string | undefined)[] = [];
    current = await rig(
      async (t) => {
        models.push(t.options.model);
        for (const id of messageIds(t.input))
          await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "ok");
      },
      { wrap: recordingHarness(opens) },
    );
    const { mingle, agentId, channel, admin } = current;
    await until(() => mingle.store.agent(agentId)?.sessionId);
    const original = mingle.store.agent(agentId)?.sessionId;

    expect((await admin("POST", `/v1/admin/agents/${agentId}/pause`)).status).toBe(200);
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { model: "haiku" })).status).toBe(200);
    expect(mingle.store.agent(agentId)?.model).toBe("haiku");
    expect(mingle.store.agent(agentId)?.sessionId).toBe(original);
    expect(opens).toHaveLength(1); // nothing opens while it is paused

    expect((await admin("POST", `/v1/admin/agents/${agentId}/resume`)).status).toBe(200);
    await until(() => opens.length === 2);
    expect(opens[1]).toEqual({ model: "haiku", resume: original });

    channel.receive({ text: "hello" });
    await until(() => models.length === 1);
    expect(models[0]).toBe("haiku");
  });
});

/** Inputs the harness saw and the sessions it opened; the next `fails` turns end as `failure`. */
function trialHarness(opens: OpenCall[], state: { fails: number; failure: Failure }, extra?: string) {
  return (h: Harness): Harness => ({
    ...h,
    available: async () => [...(await h.available()), ...(extra ? [{ id: extra, name: extra }] : [])],
    open: async (options, events) => {
      opens.push({ model: options.model ?? undefined, resume: options.resume ?? undefined });
      return h.open(options, {
        ...events,
        onTurnEnded: (outcome) => {
          if (state.fails <= 0) return events.onTurnEnded(outcome);
          state.fails--;
          events.onTurnEnded({ kind: "failed", reason: "thinking block signature invalid", failure: state.failure });
        },
      });
    },
  });
}

const replying = async (t: ScriptedTurn) => {
  for (const id of messageIds(t.input))
    await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "ok");
};

describe("handing the conversation over when the brain changes", () => {
  for (const failure of ["invalid_request", "model_refused", "input_too_large"] as const) {
    it(`opens a fresh session with a built context when the first turn on a new model fails (${failure})`, async () => {
      const opens: OpenCall[] = [];
      const state = { fails: 0, failure: failure as Failure };
      const logs: string[] = [];
      current = await rig(replying, { wrap: trialHarness(opens, state), log: (l) => logs.push(l) });
      const { mingle, agentId, channel, admin, turns } = current;
      await until(() => mingle.store.agent(agentId)?.sessionId);
      const original = mingle.store.agent(agentId)?.sessionId;
      channel.receive({ text: "Saturday hike: ridge route" });
      await until(() => channel.sent.length === 1);

      expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { model: "other-vendor" })).status).toBe(200);
      await until(() => opens.length === 2);
      expect(opens[1]).toEqual({ model: "other-vendor", resume: original });

      // The resumed history does not suit the new model: its first turn is refused.
      state.fails = 1;
      channel.receive({ text: "What time do we meet?" });
      await until(() => turns.length === 2 && mingle.store.agent(agentId)?.status === "error");
      await until(() => logs.some((l) => l.includes("history unfit for the new model")));

      channel.receive({ text: "And where?" });
      await until(() => turns.length === 3);
      expect(opens).toHaveLength(3);
      expect(opens[2]).toEqual({ model: "other-vendor", resume: undefined });
      const input = turns[2]?.input ?? "";
      expect(input).toContain("Where things stand");
      expect(input).toContain("Saturday hike: ridge route");
      expect(mingle.store.agent(agentId)?.sessionId).not.toBe(original);
      expect(mingle.store.previousSessionId(agentId)).toBe(original);
      expect(logs.some((l) => l.includes("session retired (history unfit for the new model"))).toBe(true);
      await until(() => mingle.store.agent(agentId)?.status === "idle");

      // Only the first input in the new session carries the context.
      channel.receive({ text: "Thanks" });
      await until(() => turns.length === 4);
      expect(turns[3]?.input).not.toContain("Where things stand");
      expect(opens).toHaveLength(3);
    });
  }

  it("keeps the resumed session once its first turn on the new model completes", async () => {
    const opens: OpenCall[] = [];
    const state = { fails: 0, failure: "invalid_request" as Failure };
    current = await rig(replying, { wrap: trialHarness(opens, state) });
    const { mingle, agentId, channel, admin, turns } = current;
    await until(() => mingle.store.agent(agentId)?.sessionId);
    const original = mingle.store.agent(agentId)?.sessionId;

    expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { model: "sonnet" })).status).toBe(200);
    await until(() => opens.length === 2);
    channel.receive({ text: "hello" });
    await until(() => channel.sent.length === 1);
    await until(() => mingle.store.agent(agentId)?.status === "idle");

    // A later refusal is an ordinary failure: the trial is over and the session stays.
    state.fails = 1;
    channel.receive({ text: "again" });
    await until(() => turns.length === 2 && mingle.store.agent(agentId)?.status === "error");
    channel.receive({ text: "once more" });
    await until(() => turns.length === 3);
    expect(opens).toHaveLength(2);
    expect(turns[2]?.input).not.toContain("Where things stand");
    expect(mingle.store.agent(agentId)?.sessionId).toBe(original);
    expect(mingle.store.previousSessionId(agentId)).toBeNull();
  });

  it("gives a new harness the built context on its first input", async () => {
    const opens: OpenCall[] = [];
    const logs: string[] = [];
    current = await rig(replying, {
      wrap: trialHarness(opens, { fails: 0, failure: "invalid_request" }, "other"),
      log: (l) => logs.push(l),
    });
    const { mingle, agentId, channel, admin, turns } = current;
    await until(() => mingle.store.agent(agentId)?.sessionId);
    channel.receive({ text: "Saturday hike: ridge route" });
    await until(() => channel.sent.length === 1);
    await until(() => mingle.store.agent(agentId)?.status === "idle");

    const patched = await admin("PATCH", `/v1/admin/agents/${agentId}`, { harness: "other" });
    expect(patched.status, JSON.stringify(patched.json)).toBe(200);
    await until(() => opens.length === 2);
    expect(opens[1]?.resume).toBeUndefined();
    expect(logs.some((l) => l.includes("harness changed; opened"))).toBe(true);

    channel.receive({ text: "What time do we meet?" });
    await until(() => turns.length === 2);
    const input = turns[1]?.input ?? "";
    expect(input).toContain("Where things stand");
    expect(input).toContain("Saturday hike: ridge route");
    await until(() => channel.sent.length === 2);

    channel.receive({ text: "And where?" });
    await until(() => turns.length === 3);
    expect(turns[2]?.input).not.toContain("Where things stand");
  });

  it("renames and replaces the role without interrupting a running turn", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const opens: OpenCall[] = [];
    let calls = 0;
    current = await rig(
      async (t) => {
        if (++calls === 1) {
          started.resolve();
          await release.promise;
        }
        await replying(t);
      },
      { wrap: recordingHarness(opens) },
    );
    const { mingle, agentId, channel, admin, turns } = current;
    await until(() => mingle.store.agent(agentId)?.sessionId);
    const original = mingle.store.agent(agentId)?.sessionId;

    channel.receive({ text: "first" });
    await started.promise;
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { name: "Robin" })).status).toBe(200);
    expect((await admin("PUT", `/v1/admin/agents/${agentId}/role`, { role: "A careful planner." })).status).toBe(200);
    expect(mingle.store.agent(agentId)?.name).toBe("Robin");
    expect(mingle.store.agent(agentId)?.status).toBe("thinking");
    expect(opens).toHaveLength(1);

    release.resolve();
    // The running turn finished its reply, then the session reopened once with the new settings.
    await until(() => channel.sent.length === 1);
    await until(() => opens.length === 2);
    expect(opens[1]?.resume).toBe(original);

    channel.receive({ text: "second" });
    await until(() => turns.length === 2);
    await until(() => channel.sent.length === 2);
    expect(opens).toHaveLength(2);
  });
});

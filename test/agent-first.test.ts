import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type Rig, rig, runCliNode, until } from "./helpers.ts";

/**
 * What a person can do with Mingle, an agent can do too (MING-296): its own settings from its
 * session, lines for heavy work, one answer to what one person sent in a row, notes on chats.
 */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const env = (t: ScriptedTurn) => ({ ...(t.options.env as Record<string, string>) });
const isLine = (t: ScriptedTurn) => /[\\/]lines[\\/]/.test(String(t.options.cwd));
const taskOf = (input: string) => input.match(/\[task=(t\w+)/)?.[1] as string;

/** A rig whose agent stays silent, and its main session's environment, from the first turn. */
async function session(
  line?: (t: ScriptedTurn) => Promise<void>,
): Promise<{ r: Rig; env: Record<string, string>; chat: string }> {
  let captured: Record<string, string> | undefined;
  current = await rig(async (t) => {
    if (isLine(t)) return line?.(t);
    captured ??= env(t);
  });
  current.channel.receive({ text: "@Alex hello" });
  const sessionEnv = await until(() => captured);
  const chat = current.mingle.store.agentChats(current.agentId)[0]?.id as string;
  return { r: current, env: sessionEnv, chat };
}

const cli = async (e: Record<string, string>, args: string[], stdin = "") => {
  const out = await runCliNode(e, args, stdin);
  return { ...out, text: out.stdout + out.stderr };
};

describe("one answer to what one person sent in a row", () => {
  it("settles that person's earlier messages with a reply to the last, and leaves someone else's", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    const shot = channel.receive({ text: "[screenshot]" });
    const other = channel.receive({
      text: "is the north trail open?",
      sender: { id: "u2", name: "Li Si", isBot: false },
    });
    const words = channel.receive({ text: "what does this error mean?" });
    const chat = await until(() => mingle.store.agentChats(agentId)[0]?.id);
    const message = (p: { platformId: string }) => mingle.store.messageByPlatformId(chat, p.platformId);
    const open = (p: { platformId: string }) => ["delivered", "unanswered"].includes(message(p)?.state ?? "");
    await until(() => open(shot) && open(other) && open(words) && !mingle.runtime(agentId)?.busy);

    await mingle.outbox.send(agentId, { chatId: chat, text: "A timeout.", replyTo: message(words)?.id as string });
    expect(message(words)?.state).toBe("replied");
    expect(message(shot)?.state).toBe("replied");
    // Another person's question in the same group still waits for its own answer.
    expect(message(other)?.state).not.toBe("replied");
  });

  it("does not settle what the person sent after the message it answers", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    const first = channel.receive({ text: "book the hut" });
    const later = channel.receive({ text: "and a table for dinner" });
    const chat = await until(() => mingle.store.agentChats(agentId)[0]?.id);
    const message = (p: { platformId: string }) => mingle.store.messageByPlatformId(chat, p.platformId);
    const open = (p: { platformId: string }) => ["delivered", "unanswered"].includes(message(p)?.state ?? "");
    await until(() => open(first) && open(later) && !mingle.runtime(agentId)?.busy);
    await mingle.outbox.send(agentId, { chatId: chat, text: "Booked.", replyTo: message(first)?.id as string });
    expect(message(first)?.state).toBe("replied");
    expect(message(later)?.state).not.toBe("replied");
  });
});

describe("lines for heavy work", () => {
  it("starts a line for a chat with no message, and a clean line again for a message whose line is done", async () => {
    const {
      r,
      env: e,
      chat,
    } = await session(async (t) => {
      // Each line reports in the chat, then finishes.
      await runCliNode(env(t), ["message", "send"], `report from ${taskOf(t.input)}`);
      await runCliNode(env(t), ["task", "done", taskOf(t.input)], "Reported.");
    });
    const { mingle, agentId, channel } = r;

    const both = await cli(e, ["task", "run", "Check", "--chat", chat, "--from", "m1"], "brief");
    expect(both.text).toContain("flags_conflict");
    const neither = await cli(e, ["task", "run", "Check"], "brief");
    expect(neither.text).toContain("from_required");

    const byChat = await cli(e, ["task", "run", "Morning patrol", "--chat", chat, "--json"], "Check the trails.");
    expect(byChat.code).toBe(0);
    const patrol = JSON.parse(byChat.stdout) as { id: string; fromMessage: string | null; fromChat: string };
    expect(patrol).toMatchObject({ fromMessage: null, fromChat: chat });
    await until(() => mingle.store.task(agentId, patrol.id)?.status === "done");
    // It posted in that chat, under no message, and opened no thread.
    const report = channel.sent.find((m) => m.text === `report from ${patrol.id}`);
    expect(report).toBeDefined();
    expect(report?.replyTo).toBeUndefined();
    expect(report?.inThread).toBeUndefined();

    // whoami lists only what is still under way; --all adds what finished.
    const whoami = await cli(e, ["whoami"]);
    expect(whoami.text).not.toContain(patrol.id);
    const all = await cli(e, ["whoami", "--all"]);
    expect(all.text).toContain(patrol.id);
    expect(all.text).toContain(`for ${chat}`);

    // A message whose line is done starts a clean line, not "already_running".
    const message = mingle.store.chatMessages(chat, 10).find((m) => m.direction === "in")?.id as string;
    const first = JSON.parse((await cli(e, ["task", "run", "Fix", "--from", message, "--json"], "Fix it.")).stdout);
    await until(() => mingle.store.task(agentId, first.id)?.status === "done");
    const again = await cli(e, ["task", "run", "Fix again", "--from", message, "--json"], "Fix it again.");
    expect(again.text).not.toContain("already_running");
    expect(JSON.parse(again.stdout).id).not.toBe(first.id);
  });
});

describe("an agent's own settings, in full", () => {
  it("changes its model, effort, role, tidy-up, lines and variables, and never reads a value back", async () => {
    const { r, env: e } = await session();
    const { mingle, agentId } = r;
    expect((await cli(e, ["agent", "model", "fast-model"])).text).toContain("model set to fast-model");
    expect(mingle.agent(agentId).model).toBe("fast-model");
    expect((await cli(e, ["agent", "tidy", "off"])).code).toBe(0);
    expect(mingle.agent(agentId).tidy).toBe(false);
    expect((await cli(e, ["agent", "ask-all", "on"])).code).toBe(0);
    expect(mingle.agent(agentId).askAll).toBe(true);
    expect((await cli(e, ["agent", "max-lines", "12"])).text).toContain("up to 12 lines");
    expect(mingle.agent(agentId).maxLines).toBe(12);
    expect((await cli(e, ["agent", "max-lines"])).text).toContain("up to 12 lines");
    expect((await cli(e, ["agent", "max-lines", "500"])).text).toContain("max_lines_invalid");
    expect(await cli(e, ["agent", "role"], "You plan hikes and keep the gear list.")).toMatchObject({ code: 0 });
    expect((await cli(e, ["agent", "info"])).text).toContain("lines at the same time: up to 12");

    const secret = "hunter2-very-secret";
    expect((await cli(e, ["agent", "env", "set", "TRAIL_KEY"], secret)).code).toBe(0);
    const list = await cli(e, ["agent", "env", "list", "--json"]);
    expect(list.stdout).toContain("TRAIL_KEY");
    expect(list.stdout).not.toContain(secret);

    const call = (method: string, path: string, body?: unknown) =>
      fetch(`${e.MINGLE_API}${path}`, {
        method,
        headers: { authorization: `Bearer ${e.MINGLE_TOKEN}`, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    for (const path of ["/v1/agent/me", "/v1/agent/me/env", "/v1/agent/whoami"]) {
      expect(await (await call("GET", path)).text()).not.toContain(secret);
    }
    // No route reads a value: not one variable, not the list.
    expect((await call("GET", "/v1/agent/me/env/TRAIL_KEY")).status).toBe(403);
    // One PATCH may carry several of its settings; anything else is still the owner's.
    expect((await call("PATCH", "/v1/agent/me", { effort: null, maxLines: 8, tidy: true })).status).toBe(200);
    expect(mingle.agent(agentId)).toMatchObject({ maxLines: 8, tidy: true });
    expect((await call("PATCH", "/v1/agent/me", { status: "idle" })).status).toBe(403);
    expect((await call("PATCH", "/v1/agent/me", { maxLines: 0 })).status).toBe(400);
    expect((await call("DELETE", "/v1/agent/me")).status).toBe(403);
    expect((await call("POST", "/v1/agent/me/pause")).status).toBe(403);
    expect((await call("POST", "/v1/agent/me/reset")).status).toBe(403);
    expect((await cli(e, ["agent", "env", "delete", "TRAIL_KEY"])).code).toBe(0);
    expect((await cli(e, ["agent", "env", "list"])).text).toContain("no environment variables");
  });

  it("looks at the brains and its chat apps, reconnects its own, and stops its own task", async () => {
    const { r, env: e } = await session(async () => {
      await new Promise(() => {}); // works until stopped
    });
    const { mingle, agentId } = r;
    expect((await cli(e, ["harnesses"])).text).toContain("scripted");
    expect((await cli(e, ["telemetry"])).text).toContain("anonymous usage ping");
    const connection = mingle.store.connections(agentId).find((n) => n.platform === "telegram")?.id as string;
    expect((await cli(e, ["connections"])).text).toContain(connection);
    expect((await cli(e, ["reconnect", connection])).code).toBe(0);

    // Another agent's chat app is not its own; installing a brain stays with the owner.
    const other = mingle.createAgent({ name: "Bea", role: "", harness: "scripted", model: null });
    const theirs = mingle.store.createConnection({ agentId: other.id, platform: "telegram", secretRef: "x" });
    expect((await cli(e, ["reconnect", theirs.id])).text).toContain("connection_not_found");
    const call = (method: string, path: string) =>
      fetch(`${e.MINGLE_API}${path}`, { method, headers: { authorization: `Bearer ${e.MINGLE_TOKEN}` } });
    expect((await call("POST", "/v1/agent/owner/brains/claude/install")).status).toBe(403);
    expect((await call("GET", "/v1/agent/owner/status")).status).toBe(403);
    expect((await call("GET", "/v1/agent/owner/agents/x/env")).status).toBe(403);

    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    const task = JSON.parse((await cli(e, ["task", "run", "Long", "--chat", chat, "--json"], "Go.")).stdout);
    await until(() => mingle.store.task(agentId, task.id)?.lineState === "running");
    expect((await cli(e, ["task", "stop", task.id])).text).toContain("stopped");
    await until(() => mingle.store.task(agentId, task.id)?.lineState === "ended");
    expect(mingle.store.task(agentId, task.id)?.status).toBe("closed");
    // It stopped the work itself: no note tells it what it already knows.
    expect(mingle.store.ownerNotes(agentId).some((n) => n.body.includes(task.id))).toBe(false);
  });
});

describe("reminders that stay readable", () => {
  it("lists one line each, shows one in full, and edits it in place", async () => {
    const { r, env: e, chat } = await session();
    const { mingle, agentId } = r;
    const body = `Morning patrol:\n${"check every trail camera and the gate log. ".repeat(6)}`;
    const set = JSON.parse((await cli(e, ["reminder", "set", body, "--in", "6h", "--chat", chat, "--json"])).stdout);
    const list = await cli(e, ["reminder", "list"]);
    const line = list.stdout.split("\n").find((l) => l.startsWith(set.id)) as string;
    expect(line).toContain("Morning patrol: check every");
    expect(line).toContain("…");
    expect(line).not.toContain("gate log. check every trail camera and the gate log. check every trail camera and");
    expect((await cli(e, ["reminder", "list", "--full"])).stdout).toContain(body.trimEnd());
    expect((await cli(e, ["reminder", "show", set.id])).stdout).toContain(body.trimEnd());

    const before = mingle.store.reminder(agentId, set.id);
    const edited = await cli(e, ["reminder", "edit", set.id, "Evening patrol"]);
    expect(edited.code).toBe(0);
    // Same ID; what was left out stays as it was, its time included.
    expect(mingle.store.reminder(agentId, set.id)).toMatchObject({
      body: "Evening patrol",
      chatId: chat,
      nextFireAt: before?.nextFireAt,
      rule: "once",
    });
    expect((await cli(e, ["reminder", "edit", set.id, "--every", "2h"])).code).toBe(0);
    expect(mingle.store.reminder(agentId, set.id)?.rule).toBe("every:2h");
    expect((await cli(e, ["reminder", "edit", set.id, "--text-stdin"], "Night patrol\nwith torches")).code).toBe(0);
    expect(mingle.store.reminder(agentId, set.id)?.body).toBe("Night patrol\nwith torches");
    expect((await cli(e, ["reminder", "edit", set.id])).text).toContain("nothing_to_change");
    expect((await cli(e, ["reminder", "edit", "rzzz", "x"])).text).toContain("reminder_not_found");
    expect(mingle.store.reminders(agentId)).toHaveLength(1);
  });
});

describe("a note on a chat", () => {
  it("is set by the agent or the owner, shown in chat info, and comes with the first message from there", async () => {
    const inputs: string[] = [];
    let captured: Record<string, string> | undefined;
    current = await rig(async (t) => {
      inputs.push(t.input);
      // A new session has a new token: keep the latest.
      captured = env(t);
    });
    const { channel, mingle, agentId, admin } = current;
    channel.receive({ text: "@Alex hello" });
    const e = await until(() => captured);
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;

    const set = await cli(e, ["chat", "note", chat], "Status reports here: two lines at most.");
    expect(set.text).toContain(`saved the note on ${chat}`);
    expect(mingle.store.chat(chat)?.note).toBe("Status reports here: two lines at most.");
    expect((await cli(e, ["chat", "info", chat])).text).toContain("Status reports here: two lines at most.");
    expect((await cli(e, ["chat", "note", chat], "x".repeat(3000))).text).toContain("note_too_long");

    // A new session sees it with the first message from that chat, once.
    await mingle.resetSession(agentId);
    channel.receive({ text: "@Alex how was the patrol?" });
    await until(() => inputs.some((i) => i.includes("how was the patrol?")));
    const first = inputs.find((i) => i.includes("how was the patrol?")) as string;
    expect(first).toContain(`[mingle] About chat ${chat} (Weekend hikes): Status reports here: two lines at most.`);
    // On a slow machine the turn is still running, so the next message is steered into it.
    channel.receive({ text: "@Alex and tomorrow?" });
    const delivered = (r: Rig) => r.turns.flatMap((t) => [t.input, ...t.steered]);
    const next = await until(() => delivered(current as Rig).find((i) => i.includes("and tomorrow?")));
    expect(next).not.toContain("[mingle] About chat");

    // The owner edits it from the console; the group list carries it.
    const put = await admin("PUT", `/v1/admin/agents/${agentId}/chats/${chat}/note`, { note: "Quiet after 22:00." });
    expect(put.status).toBe(200);
    const groups = (await admin("GET", `/v1/admin/agents/${agentId}/groups`)).json as { note: string | null }[];
    expect(groups[0]?.note).toBe("Quiet after 22:00.");
    expect((await cli(captured as Record<string, string>, ["chat", "note", chat, "--clear"])).text).toContain(
      "has no note now",
    );
    expect(mingle.store.chat(chat)?.note).toBeNull();
  });
});

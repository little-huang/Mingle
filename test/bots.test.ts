import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { botBrakeNote } from "../src/core/live.ts";
import { BotHops, MAX_BOT_HOPS, trigger } from "../src/core/trigger.ts";
import { messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

/** Other bots in the agent's chats, and the brake on bots waking each other (docs/spec.md 4.2). */
describe("trigger rules", () => {
  const person = { dm: false, bot: false, mentioned: false, addressed: false, hops: 0 };
  const bot = { ...person, bot: true };

  it("wakes the agent for people as before", () => {
    expect(trigger({ ...person, dm: true })).toBe("wake");
    expect(trigger({ ...person, addressed: true })).toBe("wake");
    expect(trigger(person)).toBe("background");
    // People are never braked, however long bots have been at it.
    expect(trigger({ ...person, addressed: true, hops: 99 })).toBe("wake");
  });

  it("lets a bot wake it only with a mention in the text", () => {
    expect(trigger(bot)).toBe("background");
    // A reply to the agent, or a direct message, is not a handoff.
    expect(trigger({ ...bot, addressed: true })).toBe("background");
    expect(trigger({ ...bot, dm: true })).toBe("background");
    // Writing its name in a direct message is not a handoff either, on any platform.
    expect(trigger({ ...bot, dm: true, mentioned: true })).toBe("background");
    expect(trigger({ ...bot, addressed: true, mentioned: true })).toBe("wake");
    expect(trigger({ ...bot, mentioned: true, hops: MAX_BOT_HOPS - 1 })).toBe("wake");
    expect(trigger({ ...bot, mentioned: true, hops: MAX_BOT_HOPS })).toBe("brake");
  });

  it("lets a bot hand work back by replying to what the agent sent (MING-305)", () => {
    expect(trigger({ ...bot, repliedToMe: true })).toBe("wake");
    expect(trigger({ ...bot, repliedToMe: true, hops: MAX_BOT_HOPS - 1 })).toBe("wake");
    expect(trigger({ ...bot, repliedToMe: true, hops: MAX_BOT_HOPS })).toBe("brake");
    expect(trigger({ ...bot, repliedToMe: true, botTurnLimit: 2, hops: 2 })).toBe("brake");
    // Never in a direct message, and talk in a thread both spoke in is not a reply to it.
    expect(trigger({ ...bot, dm: true, repliedToMe: true })).toBe("background");
    expect(trigger({ ...bot, addressed: true, repliedToMe: false })).toBe("background");
  });

  it("counts bot turns per chat until a person speaks, and says so once", () => {
    const hops = new BotHops();
    for (let i = 0; i < MAX_BOT_HOPS; i++) hops.woke("c1");
    hops.woke("c2");
    expect(hops.hops("c1")).toBe(MAX_BOT_HOPS);
    expect(hops.hops("c2")).toBe(1);
    expect(hops.braked("c1")).toBe(true);
    expect(hops.braked("c1")).toBe(false);
    hops.person("c1");
    expect(hops.hops("c1")).toBe(0);
    for (let i = 0; i < MAX_BOT_HOPS; i++) hops.woke("c1");
    expect(hops.braked("c1")).toBe(true);
  });

  it("names the other bot without mentioning it", () => {
    expect(botBrakeNote("telegram", "@bob_bot")).toBe(
      `bob_bot and I have gone back and forth ${MAX_BOT_HOPS} times, so I'm stopping here. @ me if you want me to go on.`,
    );
    expect(botBrakeNote("feishu", "")).toContain("我和 另一个机器人 已经来回");
  });
});

describe("bots in a chat", () => {
  let current: Rig | undefined;
  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  const bob = { id: "b9", name: "Bob", isBot: true };

  /** The session's environment, as the last turn had it: lets a test run the CLI as the agent. */
  let env: Record<string, string> = {};

  async function setup(live = false) {
    current = await rig(
      async (t) => {
        env = t.options.env as Record<string, string>;
        for (const id of messageIds(t.input)) await runCli(env, ["message", "reply", id], "ok");
      },
      { live },
    );
    return current;
  }

  it("keeps what other bots say as background, and marks them in the header", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    // Not mentioned, and a reply to the agent: kept, not delivered.
    channel.receive({ text: "deploy failed: exit 1", sender: bob, addressedToBot: false });
    channel.receive({ text: "thanks!", sender: bob, addressedToBot: true, mentioned: false });
    const chat = mingle.store.agentChats(agentId)[0] as { id: string };
    await until(() => mingle.store.chatMessages(chat.id, 10).length === 2);
    await new Promise((r) => setTimeout(r, 300));
    expect(turns).toHaveLength(0);
    expect(mingle.store.chatMessages(chat.id, 10).every((m) => m.state === "ignored")).toBe(true);

    // A person asks about it; the agent sees the bot marked when it reads the chat.
    channel.receive({ text: "@alex what did the deploy bot say?" });
    await until(() => turns.length === 1);
    const read = await runCli(env, ["message", "read", chat.id]);
    expect(read.stdout).toMatch(/from="Bob" user=u\w+ bot time=.+\ndeploy failed: exit 1/);
    const contacts = await runCli(env, ["contact", "list"]);
    expect(contacts.stdout).toMatch(/"Bob"\s+bot/);
  });

  it("keeps another bot's final answer when it edits its placeholder, without waking the agent", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    const placeholder = channel.receive({ text: "Thinking…", sender: bob, addressedToBot: false });
    const chat = mingle.store.agentChats(agentId)[0] as { id: string };
    await until(() => mingle.store.chatMessages(chat.id, 10).length === 1);
    channel.receive({ ...placeholder, text: "Deployed to staging.", edited: true });
    // Someone else cannot rewrite it, and an edit of a message never seen adds nothing.
    channel.receive({
      ...placeholder,
      text: "forged",
      sender: { id: "u1", name: "Zhang San", isBot: false },
      edited: true,
    });
    channel.receive({ text: "unknown", sender: bob, addressedToBot: false, edited: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(turns).toHaveLength(0);
    expect(mingle.store.chatMessages(chat.id, 10).map((m) => [m.body, m.state])).toEqual([
      ["Deployed to staging.", "ignored"],
    ]);

    channel.receive({ text: "@alex what did the deploy bot say?" });
    await until(() => turns.length === 1);
    const read = await runCli(env, ["message", "read", chat.id]);
    expect(read.stdout).toContain("Deployed to staging.");
    expect(read.stdout).not.toContain("Thinking…");
  });

  it("delivers the first explicit mention in a bot edit once, under the placeholder's ID", async () => {
    const { mingle, channel, agentId, turns } = await setup(true);
    const placeholder = channel.receive({ text: "Thinking…", sender: bob, addressedToBot: false });
    const chat = mingle.store.agentChats(agentId)[0] as { id: string };
    const original = mingle.store.messageByPlatformId(chat.id, placeholder.platformId);
    if (!original) throw new Error("missing placeholder");
    const edit = { ...placeholder, edited: true, addressedToBot: true, text: "Check staging" } as const;
    // The adapter strips the mention, so the text can stay the same when the mention arrives.
    channel.receive({ ...edit, mentioned: false });
    expect(mingle.store.message(original.id)?.triggers).toBe(false);
    channel.receive({ ...edit, mentioned: true });
    channel.receive({ ...edit, mentioned: true });
    expect(mingle.store.message(original.id)?.triggers).toBe(true);
    await until(() => mingle.store.message(original.id)?.state === "replied");
    channel.receive({ ...edit, text: "Check production", mentioned: true });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.input).toContain("Check staging");
    expect(mingle.store.chatMessages(chat.id, 10).filter((m) => m.direction === "in")).toMatchObject([
      { id: original.id, body: "Check production", state: "replied" },
    ]);
    expect(channel.lives).toHaveLength(1);
    expect(channel.lives[0]?.mention).toBeFalsy();
    const human = channel.receive({ text: "How did it go?" });
    expect(channel.lives[1]?.mention).toBe(human.sender.id);
  });

  it("routes a bot's edited channel message into the mentioned thread and asks before delivering", async () => {
    current = await rig(async () => {}, { trust: "public", owner: "o1" });
    const { mingle, channel, agentId, turns } = current;
    const placeholder = channel.receive({ text: "Thinking…", sender: bob, addressedToBot: false });
    const group = mingle.store.agentChats(agentId)[0];
    if (!group) throw new Error("missing group");
    const original = mingle.store.messageByPlatformId(group.id, placeholder.platformId);
    if (!original) throw new Error("missing placeholder");
    const edit = {
      ...placeholder,
      chat: { kind: "thread", platformId: "-100:123", parent: placeholder.chat },
      edited: true,
      mentioned: true,
      addressedToBot: true,
      text: "Review this",
    } as const;
    channel.receive(edit);
    const thread = mingle.store.chatByPlatformId(group.connectionId, edit.chat.platformId);
    expect(thread?.parentId).toBe(group.id);
    expect(mingle.store.heldMessages(agentId)).toMatchObject([{ id: original.id, chatId: thread?.id }]);
    mingle.store.moveInbound([original.id], "refuse");
    mingle.store.setChatAccess(group.id, "allowed");
    channel.receive(edit);
    expect(mingle.store.message(original.id)?.state).toBe("ignored");
    expect(turns).toHaveLength(0);
  });

  it("never promotes edits of human messages, DMs, history or blocked bot mentions", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    const human = channel.receive({ text: "hello", addressedToBot: false });
    const history = channel.receive({ sender: bob, earlier: true, text: "old", addressedToBot: false });
    const dm = channel.receive({ text: "hello", sender: bob, chat: { kind: "dm", platformId: "dm" } });
    const group = mingle.store.agentChats(agentId).find((c) => c.kind === "group");
    if (!group) throw new Error("missing group");
    const edit = { edited: true, text: "Review this", addressedToBot: true, mentioned: true } as const;
    for (const { platformId, chat, sender } of [human, history, dm]) {
      channel.receive({ platformId, chat, sender, ...edit });
    }
    const blocked = channel.receive({ text: "Thinking…", sender: bob, addressedToBot: false });
    mingle.store.setChatAccess(group.id, "blocked");
    channel.receive({ ...blocked, ...edit });
    mingle.store.setChatAccess(group.id, "allowed");
    channel.receive({ ...blocked, ...edit });
    for (const chat of mingle.store.agentChats(agentId)) {
      expect(mingle.store.chatMessages(chat.id, 10).every((m) => m.state === "ignored" && m.body === edit.text)).toBe(
        true,
      );
    }
    expect(turns).toHaveLength(0);
  });

  it("keeps a group's earlier messages as background, even the ones that @ it", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    channel.receive({ text: "@alex where on Saturday?", earlier: true, sentAt: Date.now() - 60_000 });
    channel.receive({
      text: "deploy failed",
      sender: bob,
      mentioned: true,
      earlier: true,
      sentAt: Date.now() - 30_000,
    });
    const chat = mingle.store.agentChats(agentId)[0] as { id: string };
    await until(() => mingle.store.chatMessages(chat.id, 10).length === 2);
    await new Promise((r) => setTimeout(r, 300));
    expect(turns).toHaveLength(0);
    expect(mingle.store.chatMessages(chat.id, 10).every((m) => m.state === "ignored")).toBe(true);
    // Read when someone asks now: the past is there, counted as unseen.
    channel.receive({ text: "@alex so, where?" });
    await until(() => turns.length === 1);
    const read = await runCli(env, ["message", "read", chat.id]);
    expect(read.stdout).toContain("where on Saturday?");
  });

  it("applies the group limit in each thread, even with background listening off", async () => {
    const { mingle, channel, agentId, admin } = await setup();
    const { chat } = channel.receive({ text: "arrived", sender: bob, addressedToBot: false });
    const group = await until(() => mingle.store.agentChats(agentId)[0]);
    const path = `/v1/admin/agents/${agentId}/chats/${group.id}`;
    const conversations = async () => (await admin("GET", `/v1/admin/agents/${agentId}/conversations`)).json;
    expect(await conversations()).toMatchObject([{ botTurnLimit: 5 }]);
    await admin("PUT", `${path}/listen`, { listen: false });
    for (const limit of [null, 0, 101, 1.5, "5", false]) {
      expect((await admin("PUT", `${path}/bot-turn-limit`, { limit })).status).toBe(400);
    }
    const set = (limit: number) => admin("PUT", `${path}/bot-turn-limit`, { limit });
    expect((await set(100)).status).toBe(200);
    expect(await conversations()).toMatchObject([{ botTurnLimit: 100, listen: false }]);
    expect((await set(1)).status).toBe(200);
    const thread = { kind: "thread", platformId: "-100:1", parent: chat } as const;
    const ask = (target: typeof chat) => {
      const message = channel.receive({ text: "question", chat: target, sender: bob, mentioned: true });
      const stored = mingle.store.chatByPlatformId(group.connectionId, target.platformId);
      if (!stored) throw new Error("missing chat");
      return mingle.store.messageByPlatformId(stored.id, message.platformId)?.triggers;
    };
    expect(ask(chat)).toBe(true);
    expect(ask(chat)).toBe(false);
    expect(ask(thread)).toBe(true);
    expect(ask(thread)).toBe(false);
    await until(() => channel.sent.filter((m) => m.text.includes("1 time,")).length === 2);
    expect(ask({ kind: "group", platformId: "other" })).toBe(true);
    expect(ask({ kind: "group", platformId: "other" })).toBe(true);
    expect((await set(2)).status).toBe(200);
    expect(ask(chat)).toBe(true);
    expect(ask(chat)).toBe(false);
    await until(() => channel.sent.some((m) => m.text.includes("2 times,")));
    expect((await set(5)).status).toBe(200);
    expect(mingle.store.chat(group.id)?.botTurnLimit).toBe(5);
  });

  it("stops bots waking it after five turns in a row, until a person speaks", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    const ask = (text: string) => channel.receive({ text, sender: bob, mentioned: true });
    const editedAsk = (text: string) => {
      const placeholder = channel.receive({ text: "Thinking…", sender: bob, addressedToBot: false });
      return channel.receive({ ...placeholder, text, edited: true, mentioned: true, addressedToBot: true });
    };
    const first = editedAsk("@alex round 1");
    channel.receive(first); // Duplicate edit counts once.
    await until(() => turns.length === 1);
    for (let i = 2; i <= 5; i++) {
      ask(`@alex round ${i}`);
      await until(() => turns.length === i);
    }
    const before = channel.sent.length;
    const stoppedEdit = editedAsk("@alex round 6");
    ask("@alex round 7");
    // Said once, not quoting the bot, and the bot's messages are kept without waking the agent.
    await until(() => channel.sent.some((m) => m.text.includes("back and forth")));
    await new Promise((r) => setTimeout(r, 300));
    const notes = channel.sent.slice(before).filter((m) => m.text.includes("back and forth"));
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain("Bob and I");
    expect(notes[0]?.replyTo).toBeUndefined();
    expect(turns).toHaveLength(5);
    const chat = mingle.store.agentChats(agentId)[0] as { id: string };
    const stopped = mingle.store.chatMessages(chat.id, 50).filter((m) => m.body.startsWith("@alex round 6"));
    expect(stopped[0]?.state).toBe("ignored");

    // A person speaking, even without addressing the agent, gives bots their turns back.
    channel.receive({ text: "carry on, you two", addressedToBot: false });
    channel.receive(stoppedEdit);
    expect(mingle.store.messageByPlatformId(chat.id, stoppedEdit.platformId)?.triggers).toBe(false);
    ask("@alex round 8");
    await until(() => turns.length === 6);
  });

  it("learns whom a message mentions, so the agent can mention them back (MING-107)", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    channel.receive({
      text: "@alex @Bryce小跟班 你们聊几句",
      mentions: [{ id: "ou_bryce", name: "Bryce小跟班", isBot: true }],
    });
    await until(() => turns.length === 1);
    const connection = mingle.store.connections(agentId).filter((n) => n.platform !== "local")[0];
    expect(mingle.store.contactByPlatformId(connection?.id as string, "ou_bryce")).toMatchObject({
      name: "Bryce小跟班",
      isBot: true,
    });
  });

  it("recognizes this computer's agents, and never makes a bot the owner", async () => {
    const { mingle, channel, agentId, turns, admin } = await setup();
    // The bot this computer runs on the platform: the platform does not flag it, Mingle knows it.
    channel.receive({
      text: "hi",
      chat: { platformId: "bot1", kind: "dm" },
      sender: { id: "bot1", name: "Alex", isBot: false },
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(turns).toHaveLength(0);
    const connection = mingle.store.connections(agentId).filter((n) => n.platform !== "local")[0];
    expect(connection?.ownerId).toBeNull();
    expect(mingle.store.contactByPlatformId(connection?.id as string, "bot1")?.isBot).toBe(true);

    // A claim code read back from the chat's history (MING-300) is the past: it claims nothing.
    channel.receive({
      text: connection?.claimCode as string,
      chat: { platformId: "me", kind: "dm" },
      sender: { id: "me", name: "Me", isBot: false },
      earlier: true,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(mingle.store.connection(connection?.id as string)?.ownerId).toBeNull();
    // The owner claims the bot with its code (docs/spec.md 4.7), then marks an account the platform
    // does not flag; the owner cannot be marked.
    channel.receive({
      text: connection?.claimCode as string,
      chat: { platformId: "me", kind: "dm" },
      sender: { id: "me", name: "Me", isBot: false },
    });
    await until(() => mingle.store.connection(connection?.id as string)?.ownerId === "me");
    channel.receive({
      text: "hello",
      chat: { platformId: "me", kind: "dm" },
      sender: { id: "me", name: "Me", isBot: false },
    });
    await until(() => turns.length === 1);
    channel.receive({ text: "@alex ping", sender: { id: "u5", name: "Carol's agent", isBot: false } });
    await until(() => turns.length === 2);
    const carol = mingle.store.contactByPlatformId(connection?.id as string, "u5");
    const marked = await admin("PATCH", `/v1/admin/agents/${agentId}/contacts/${carol?.id}`, { bot: true });
    expect(marked.json).toEqual({ id: carol?.id, name: "Carol's agent", bot: true });
    channel.receive({
      text: "ping again",
      sender: { id: "u5", name: "Carol's agent", isBot: false },
      mentioned: false,
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(turns).toHaveLength(2);
    const me = mingle.store.contactByPlatformId(connection?.id as string, "me");
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}/contacts/${me?.id}`, { bot: true })).status).toBe(409);
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}/contacts/${carol?.id}`, { bot: "yes" })).status).toBe(
      400,
    );
  });

  it("wakes the agent when a bot replies to anything it sent, the text or a file (MING-305)", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    channel.filesApart = true;
    channel.receive({ text: "@alex 写个方案，给 Bob 审一下" });
    await until(() => turns.length === 1);
    const chat = mingle.store.agentChats(agentId)[0] as { id: string };
    // The answer goes out as the text and two files: three messages on the platform.
    const dir = mkdtempSync(join(tmpdir(), "mingle-files-"));
    writeFileSync(join(dir, "plan.md"), "# plan");
    writeFileSync(join(dir, "risks.md"), "# risks");
    const report = await mingle.outbox.send(agentId, {
      chatId: chat.id,
      text: "@Bob 请审稿",
      files: [join(dir, "plan.md"), join(dir, "risks.md")],
    });
    rmSync(dir, { recursive: true, force: true });
    const sent = report.messages[0];
    const ids = channel.sent.at(-1)?.platformId as string;
    const [textId, , secondFile] = [ids, String(Number(ids) + 1), String(Number(ids) + 2)];
    expect(sent?.platformId).toBe(textId);
    for (const id of [textId, secondFile]) expect(mingle.store.messageByPlatformId(chat.id, id)?.id).toBe(sent?.id);

    // Bob answers under the second file without writing Alex's name: a handoff back, it wakes Alex.
    channel.receive({
      text: "看完了，两处要改",
      sender: bob,
      replyTo: secondFile,
      mentioned: false,
      addressedToBot: false,
    });
    await until(() => turns.length === 2);
    const answer = mingle.store.chatMessages(chat.id, 20).find((m) => m.body === "看完了，两处要改");
    expect(answer?.replyTo).toBe(sent?.id);
    expect(answer?.triggers).toBe(true);
    // A person quoting the text reaches the same message.
    channel.receive({ text: "按 Bob 说的改", replyTo: textId, mentioned: false, addressedToBot: false });
    await until(() => turns.length === 3);
    expect(mingle.store.chatMessages(chat.id, 30).find((m) => m.body === "按 Bob 说的改")?.replyTo).toBe(sent?.id);
  });

  it("stays quiet for bots talking on in a thread it spoke in, or to the group (MING-305)", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    const thread = {
      platformId: "-100:om_root",
      kind: "thread" as const,
      parent: { platformId: "-100", name: "Weekend hikes" },
      followUp: true as const,
    };
    channel.receive({ text: "@alex 这周去哪", chat: thread });
    await until(() => turns.length === 1);
    await until(() => channel.sent.length === 1);
    // Bob speaks to the people in the same thread, and to the whole group: neither is for Alex.
    channel.receive({ text: "我也去", chat: thread, sender: bob, mentioned: false, addressedToBot: false });
    channel.receive({ text: "进度：50%", sender: bob, mentioned: false, addressedToBot: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(turns).toHaveLength(1);
    const chats = mingle.store.agentChats(agentId);
    const background = chats.flatMap((c) => mingle.store.chatMessages(c.id, 10)).filter((m) => m.senderId === "b9");
    expect(background.map((m) => m.state)).toEqual(["ignored", "ignored"]);
  });

  it("knows this computer's other bots by the messages they send, and learns their names (MING-305)", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    const tibo = mingle.createAgent({ name: "Tibo", role: "Reviews plans.", harness: "scripted", model: null });
    await mingle.addConnection(tibo.id, "telegram", { token: "fake2", bot: "bot2", botName: "Tibo" });
    await until(() => channel.bots.has("bot2") && channel.bots.has("bot1"));
    // A person asks Tibo in the group; Tibo answers there.
    channel.receiveBy("bot2", { text: "@Tibo 看看计划" });
    await until(() => turns.length === 1);
    await until(() => channel.sent.length === 1);
    const answer = channel.sent[0] as { platformId: string; text: string };
    // Alex's bot sees the same message under an ID of its own for Tibo, unnamed and unflagged (Feishu apps).
    channel.receiveBy("bot1", {
      platformId: answer.platformId,
      text: answer.text,
      sender: { id: "ou_tibo_for_alex", name: "", isBot: false },
      mentioned: false,
      addressedToBot: false,
    });
    const alexConnection = mingle.store.connections(agentId).find((n) => n.platform === "telegram");
    const contact = await until(() => {
      const c = mingle.store.contactByPlatformId(alexConnection?.id as string, "ou_tibo_for_alex");
      return c?.isBot ? c : undefined;
    });
    expect(contact.name).toBe("Tibo");
    await new Promise((r) => setTimeout(r, 200));
    expect(turns).toHaveLength(1);
    // Alex can now hand work to Tibo by name: the mention resolves to the ID Alex's bot knows.
    const chat = mingle.store.agentChats(agentId).find((c) => c.kind === "group") as { id: string };
    const report = await mingle.outbox.send(agentId, { chatId: chat.id, text: "@Tibo 改好了，再看一眼" });
    expect(report.unmatched).toEqual([]);
    expect(channel.sent.at(-1)?.mentions?.map((m) => m.id)).toEqual(["ou_tibo_for_alex"]);
  });

  it("learns a sibling bot when its message reached this bot before the send came back (MING-305)", async () => {
    const { mingle, channel, agentId } = await setup();
    const tibo = mingle.createAgent({ name: "Tibo", role: "Reviews plans.", harness: "scripted", model: null });
    await mingle.addConnection(tibo.id, "telegram", { token: "fake2", bot: "bot2", botName: "Tibo" });
    await until(() => channel.bots.has("bot2") && channel.bots.has("bot1"));
    // Both bots are in the group.
    channel.receiveBy("bot2", { text: "大家好", mentioned: false, addressedToBot: false });
    channel.receiveBy("bot1", { text: "大家好", mentioned: false, addressedToBot: false });
    const tiboChat = await until(() => mingle.store.agentChats(tibo.id).find((c) => c.kind === "group"));
    // The platform's event for Tibo's next message reaches Alex's bot first, under the ID it will have.
    const next = channel.nextId();
    channel.receiveBy("bot1", {
      platformId: next,
      text: "我来看",
      sender: { id: "ou_tibo_for_alex", name: "", isBot: false },
      mentioned: false,
      addressedToBot: false,
    });
    const alexConnection = mingle.store.connections(agentId).find((n) => n.platform === "telegram");
    await until(() => mingle.store.contactByPlatformId(alexConnection?.id as string, "ou_tibo_for_alex"));
    await mingle.outbox.send(tibo.id, { chatId: tiboChat.id, text: "我来看" });
    expect(channel.sent.at(-1)?.platformId).toBe(next);
    expect(mingle.store.contactByPlatformId(alexConnection?.id as string, "ou_tibo_for_alex")).toMatchObject({
      name: "Tibo",
      isBot: true,
    });
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { type TgMessage, toInbound } from "../src/channels/telegram/telegram.ts";
import { forOwner, ownerSpoke, STAND_IN_FRESH_MS, threadUnder } from "../src/core/standin.ts";
import { type Rig, rig, runCli, until } from "./helpers.ts";

/** Handling what @-mentions the owner in a group (docs/spec.md 4.2 "替我处理"). */
describe("stand-in rules", () => {
  const base = { ownerId: "boss", senderId: "u1", mentions: [] as string[], quotedSender: null, addressed: false };

  it("is for the owner when it @s them or replies to them, never their own or one to the agent", () => {
    expect(forOwner({ ...base, mentions: ["boss"] })).toBe(true);
    expect(forOwner({ ...base, quotedSender: "boss" })).toBe(true);
    expect(forOwner({ ...base, mentions: ["someone"] })).toBe(false);
    // @all names nobody by ID.
    expect(forOwner(base)).toBe(false);
    expect(forOwner({ ...base, senderId: "boss", mentions: ["boss"] })).toBe(false);
    expect(forOwner({ ...base, mentions: ["boss"], addressed: true })).toBe(false);
    expect(forOwner({ ...base, ownerId: null, mentions: ["boss"] })).toBe(false);
  });

  it("calls it off on any word on the short wait, only on an answer on a long one", () => {
    const short = { waitMs: 15_000, askerId: "u1", messageId: "m1" };
    const long = { ...short, waitMs: 600_000 };
    const other = { replyTo: null, inItsThread: false, mentions: [] };
    expect(ownerSpoke(short, other)).toBe("cancel");
    expect(ownerSpoke(long, other)).toBe("missed");
    expect(ownerSpoke(long, { ...other, replyTo: "m1" })).toBe("cancel");
    expect(ownerSpoke(long, { ...other, inItsThread: true })).toBe("cancel");
    expect(ownerSpoke(long, { ...other, mentions: ["u1"] })).toBe("cancel");
  });

  it("knows a thread opened under a message", () => {
    expect(threadUnder("C1:171.5", "C1", "171.5")).toBe(true);
    expect(threadUnder("9981", "G1", "9981")).toBe(true);
    expect(threadUnder("C1:171.6", "C1", "171.5")).toBe(false);
    expect(threadUnder("C1:171.5", "C1", null)).toBe(false);
  });
});

describe("telegram mentions of people", () => {
  const me = { id: 42, is_bot: true, first_name: "Alex", username: "AlexBot" };
  const group = { id: -100, type: "supergroup", title: "Hikes" };
  const message = (over: Partial<TgMessage>): TgMessage =>
    ({
      message_id: 1,
      date: 1_700_000_000,
      chat: group,
      from: { id: 7, is_bot: false, first_name: "Zhang" },
      text: "hi",
      ...over,
    }) as TgMessage;

  it("reports people mentioned by ID, and by a username it has seen speak", () => {
    const byId = toInbound(
      message({
        text: "Li can you check",
        entities: [{ type: "text_mention", offset: 0, length: 2, user: { id: 9, is_bot: false, first_name: "Li" } }],
      }),
      me,
    );
    expect(byId?.mentions).toEqual([{ id: "9", name: "Li", isBot: false }]);

    const usernames = new Map<string, string>();
    const unknown = toInbound(
      message({ text: "@boss_li ping", entities: [{ type: "mention", offset: 0, length: 8 }] }),
      me,
      usernames,
    );
    expect(unknown?.mentions).toBeUndefined();
    // The owner said something once: their username is known from then on.
    toInbound(message({ from: { id: 9, is_bot: false, first_name: "Li", username: "Boss_Li" } }), me, usernames);
    const known = toInbound(
      message({ text: "@boss_li ping", entities: [{ type: "mention", offset: 0, length: 8 }] }),
      me,
      usernames,
    );
    expect(known?.mentions).toEqual([{ id: "9", name: "boss_li", isBot: false }]);
    // The bot's own @ is not someone else.
    const bot = toInbound(
      message({ text: "@AlexBot hi", entities: [{ type: "mention", offset: 0, length: 8 }] }),
      me,
      usernames,
    );
    expect(bot?.mentions).toBeUndefined();
  });

  it("says whom a reply answers, even when the bot never saw that message", () => {
    const reply = toInbound(
      message({ reply_to_message: message({ message_id: 5, from: { id: 9, is_bot: false, first_name: "Li" } }) }),
      me,
    );
    expect(reply).toMatchObject({ replyTo: "5", replyToSender: "9", addressedToBot: false });
  });
});

describe("handling mentions of the owner", () => {
  let current: Rig | undefined;
  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  const OWNER = "boss";
  const ownerMention = [{ id: OWNER, name: "Boss", isBot: false }];
  /** What the agent got for its owner; the script does nothing with it. */
  let standIns: string[] = [];
  let reply: ((input: string) => Promise<void>) | undefined;
  let agentEnv: Record<string, string> = {};

  async function setup(standIn: { waitMs?: number; mode?: "ask" | "answer" } = {}, listen = false) {
    standIns = [];
    reply = undefined;
    current = await rig(
      async (t) => {
        agentEnv = t.options.env as Record<string, string>;
        if (t.input.includes("[mingle] For your owner")) {
          standIns.push(t.input);
          if (reply) await reply(t.input);
        }
      },
      { owner: OWNER, live: true },
    );
    const r = current;
    // The owner speaks in the group first, so it exists and is let in.
    r.channel.receive({ text: "morning", addressedToBot: false, sender: { id: OWNER, name: "Boss", isBot: false } });
    const chat = await until(() => r.mingle.store.agentChats(r.agentId).find((c) => c.kind === "group"));
    await r.admin("PUT", `/v1/admin/agents/${r.agentId}/chats/${chat.id}/listen`, { listen });
    const set = await r.admin("PUT", `/v1/admin/agents/${r.agentId}/chats/${chat.id}/stand-in`, {
      on: true,
      ...standIn,
    });
    expect(set.status).toBe(200);
    return { r, chat: chat.id };
  }

  const ask = (r: Rig, text = "Boss, can you approve the budget?") =>
    r.channel.receive({ text, addressedToBot: false, mentions: ownerMention });
  const fromOwner = (r: Rig, over: Parameters<Rig["channel"]["receive"]>[0]) =>
    r.channel.receive({ addressedToBot: false, sender: { id: OWNER, name: "Boss", isBot: false }, ...over });
  const pending = (r: Rig, chat: string) => r.mingle.store.standInsIn(chat);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("waits for the owner, then hands it over quietly with what was said since", async () => {
    const { r, chat } = await setup();
    ask(r);
    await until(() => pending(r, chat).length === 1);
    r.channel.receive({
      text: "also the venue is booked",
      addressedToBot: false,
      sender: { id: "u2", name: "Li", isBot: false },
    });
    await sleep(50);
    expect(standIns).toHaveLength(0);
    r.mingle.fireStandIns(Date.now() + 16_000);
    await until(() => standIns.length === 1);
    const input = standIns[0] ?? "";
    expect(input).toMatch(/^\[mingle\] For your owner in c\w+: someone there asked your owner/);
    expect(input).toContain("Do not speak in the group");
    expect(input).toContain("can you approve the budget?");
    expect(input).toContain("also the venue is booked");
    // The owner's direct chat is not known yet and the fake app cannot open one: the console's.
    const local = r.mingle.localChatOf(r.agentId)?.id as string;
    expect(input).toContain(`message send --to ${local}`);
    expect(pending(r, chat)).toHaveLength(0);
    await sleep(300);
    // Thinking out of sight: no reaction, no live reply, nothing owed.
    expect(r.channel.reactions).toHaveLength(0);
    expect(r.channel.lives).toHaveLength(0);
    const asked = r.mingle.store.chatMessages(chat, 10).find((m) => m.body.includes("budget"));
    expect(asked?.state).toBe("ignored");
    // Nothing left to remind it about.
    expect(standIns).toHaveLength(1);
  });

  it("answers in the group on its own where the group says so", async () => {
    const { r, chat } = await setup({ mode: "answer" });
    reply = async (input) => {
      const id = /msg=(m\w+)/.exec(input)?.[1] as string;
      await runCli(agentEnv, ["message", "reply", id], "Approved up to 5k, per the plan.");
    };
    ask(r);
    await until(() => pending(r, chat).length === 1);
    r.mingle.fireStandIns(Date.now() + 16_000);
    await until(() => r.channel.sent.length === 1);
    expect(standIns[0]).toContain("If you can answer it or take care of it with confidence");
  });

  it("lets the owner take it on the short wait by saying anything there", async () => {
    const { r, chat } = await setup();
    ask(r);
    await until(() => pending(r, chat).length === 1);
    fromOwner(r, { text: "on it" });
    await until(() => pending(r, chat).length === 0);
    r.mingle.fireStandIns(Date.now() + 16_000);
    await sleep(200);
    expect(standIns).toHaveLength(0);
  });

  it("takes it back when the owner speaks while the agent is still on it", async () => {
    const { r, chat } = await setup();
    let release: () => void = () => {};
    reply = () => new Promise<void>((resolve) => (release = resolve));
    ask(r);
    await until(() => pending(r, chat).length === 1);
    r.mingle.fireStandIns(Date.now() + 16_000);
    await until(() => standIns.length === 1);
    fromOwner(r, { text: "got it, approving now" });
    const turn = r.turns.find((t) => t.input.includes("[mingle] For your owner"));
    await until(() => turn?.steered.some((s) => s.includes("is theirs again")));
    release();
  });

  it("on a long wait, an answer calls it off and other talk only gets the owner reminded", async () => {
    const { r, chat } = await setup({ waitMs: 600_000 });
    const first = ask(r, "Boss, are you joining Saturday?");
    await until(() => pending(r, chat).length === 1);
    const asked = r.mingle.store.messageByPlatformId(chat, first.platformId);
    fromOwner(r, { text: "yes!", replyTo: first.platformId });
    await until(() => pending(r, chat).length === 0);
    expect(asked).toBeDefined();

    ask(r, "Boss, budget?");
    await until(() => pending(r, chat).length === 1);
    fromOwner(r, { text: "lunch anyone?" });
    await until(() => pending(r, chat)[0]?.missed === true);
    // The owner @-ing whoever asked also counts as answering; this asker was someone else.
    r.mingle.fireStandIns(Date.now() + 601_000);
    await until(() => standIns.length === 1);
    expect(standIns[0]).toContain("likely missed it");
    expect(standIns[0]).toContain("do not answer for them in the group");
  });

  it("does not wait on what also @s the agent, and works with hearing everything off", async () => {
    const { r, chat } = await setup();
    r.channel.receive({ text: "@Alex and Boss, thoughts?", addressedToBot: true, mentions: ownerMention });
    await sleep(200);
    expect(pending(r, chat)).toHaveLength(0);
    // Hearing everything is off in this group, and a mention of the owner still waits.
    ask(r);
    await until(() => pending(r, chat).length === 1);
  });

  it("keeps the schedule across a restart, and lets go of what is over a day old", async () => {
    const { r, chat } = await setup();
    ask(r);
    await until(() => pending(r, chat).length === 1);
    // Kept in the database: what start() fires again after a restart.
    const [waiting] = pending(r, chat);
    expect(r.mingle.store.nextStandInAt()).toBe(waiting?.dueAt);
    r.mingle.store.db
      .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
      .run(Date.now() - STAND_IN_FRESH_MS - 60_000, waiting?.messageId as string);
    r.mingle.fireStandIns(Date.now() + 16_000);
    await sleep(200);
    expect(standIns).toHaveLength(0);
    expect(pending(r, chat)).toHaveLength(0);
  });

  it("drops what waits when turned off or the agent is paused", async () => {
    const { r, chat } = await setup({ waitMs: 7_200_000 });
    ask(r);
    await until(() => pending(r, chat).length === 1);
    await r.admin("PUT", `/v1/admin/agents/${r.agentId}/chats/${chat}/stand-in`, { on: false });
    expect(pending(r, chat)).toHaveLength(0);
    await r.admin("PUT", `/v1/admin/agents/${r.agentId}/chats/${chat}/stand-in`, { on: true });
    ask(r, "Boss, again?");
    await until(() => pending(r, chat).length === 1);
    await r.mingle.pauseAgent(r.agentId);
    expect(pending(r, chat)).toHaveLength(0);
  });

  it("shows and validates the group's setting", async () => {
    const { r, chat } = await setup();
    const groups = (await r.admin("GET", `/v1/admin/agents/${r.agentId}/groups`)).json as { standIn: unknown }[];
    expect(groups[0]?.standIn).toEqual({ on: true, waitMs: 15_000, mode: "ask" });
    const bad = await r.admin("PUT", `/v1/admin/agents/${r.agentId}/chats/${chat}/stand-in`, { waitMs: 1234 });
    expect(bad.status).toBe(400);
    const set = await r.admin("PUT", `/v1/admin/agents/${r.agentId}/chats/${chat}/stand-in`, {
      waitMs: 7_200_000,
      mode: "answer",
    });
    expect(set.json).toEqual({ on: true, waitMs: 7_200_000, mode: "answer" });
  });
});

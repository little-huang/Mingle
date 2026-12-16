import { afterEach, describe, expect, it } from "vitest";
import type { Capabilities, ChannelConnection, OutboundMessage, SendResult } from "../src/channels/channel.ts";
import { Outbox } from "../src/core/outbox.ts";
import { matchReplyWatchInbound, ReplyWatchScheduler } from "../src/core/reply-watch.ts";
import { Store } from "../src/store/store.ts";
import { type Rig, rig, until } from "./helpers.ts";

let currentRig: Rig | undefined;
afterEach(async () => {
  await currentRig?.close();
  currentRig = undefined;
});

function fakeChannel(): ChannelConnection {
  let seq = 0;
  const caps: Capabilities = {
    maxTextLength: 4000,
    mentions: true,
    quoteReply: false,
    reactions: false,
    typingIndicator: false,
    fileUpload: false,
    fileDownload: false,
    listMembers: false,
  };
  return {
    bot: { id: "bot-owner", name: "小黄" },
    capabilities: () => caps,
    send: async (_msg: OutboundMessage): Promise<SendResult> => ({
      kind: "sent",
      platformId: `plat-msg-${++seq}`,
    }),
    react: async () => {},
    setTyping: async () => {},
    download: async () => undefined,
    listMembers: async () => [],
    close: async () => {},
  };
}

function setupStore(nowMs: () => number) {
  const store = new Store(":memory:", nowMs);
  const agent = store.createAgent({ name: "小满", slug: "xiaoman", harness: "codex" });
  const conn = store.createConnection({ agentId: agent.id, platform: "dingtalk-personal", secretRef: "dws:default" });
  store.updateConnection(conn.id, { ownerId: "owner-1" });
  const chat = store.upsertChat({
    connectionId: conn.id,
    platformId: "cid-group-1",
    kind: "group",
    name: "研发联调群",
  });
  store.setChatOutboundPolicy(chat.id, "auto");
  store.touchContact(conn.id, "u-yangyu", "羊羽");
  return { store, agent, conn, chat };
}

describe("multi-task-line reply watches", () => {
  it("merges concurrent tasks into one watch per person and only closes parent when last item closes", () => {
    let clock = new Date(2026, 11, 16, 10, 0, 0).getTime();
    const { store, agent, chat } = setupStore(() => clock);

    const w1 = store.upsertReplyWatch({
      agentId: agent.id,
      chatId: chat.id,
      targetPlatformId: "u-yangyu",
      targetName: "羊羽",
      sentMessageId: "m-1",
      sentMessageIds: ["m-1", "plat-1"],
      lineTaskId: "t-nav",
      summary: "移动端导航胶囊样式调整已提测，请确认",
      urgency: "normal",
      ackCompletes: false,
      maxChases: 2,
      nextCheckAt: clock + 5 * 60_000,
    });
    expect(w1.items).toHaveLength(1);
    expect(w1.urgency).toBe("normal");

    clock += 60_000;
    const w2 = store.upsertReplyWatch({
      agentId: agent.id,
      chatId: chat.id,
      targetPlatformId: "u-yangyu",
      targetName: "羊羽",
      sentMessageId: "m-2",
      sentMessageIds: ["m-2", "plat-2"],
      lineTaskId: "t-jenkins",
      summary: "Jenkins 打包构建卡住已修复，请复测",
      urgency: "urgent",
      ackCompletes: true,
      maxChases: 2,
      nextCheckAt: clock + 5 * 60_000,
    });

    // Same watch row, 2 items, strictest urgency (urgent), conservative ackCompletes (false because item 1 needs real reply)
    expect(w2.id).toBe(w1.id);
    expect(w2.items).toHaveLength(2);
    expect(w2.urgency).toBe("urgent");
    expect(w2.ackCompletes).toBe(false);

    const [firstItem, secondItem] = w2.items;
    expect(firstItem).toBeDefined();
    expect(secondItem).toBeDefined();

    // Close only the urgent Jenkins item -> parent remains watching and drops back to normal urgency
    const afterFirstClose = store.closeReplyWatchItem(w2.id, secondItem?.id ?? "", "replied", clock + 120_000);
    expect(afterFirstClose?.status).toBe("watching");
    expect(afterFirstClose?.urgency).toBe("normal");
    expect(afterFirstClose?.items.filter((i) => i.status === "watching")).toHaveLength(1);

    // Close remaining item -> parent watch finishes
    const afterAllClosed = store.closeReplyWatchItem(w2.id, firstItem?.id ?? "", "replied", clock + 180_000);
    expect(afterAllClosed?.status).toBe("replied");
    expect(afterAllClosed?.items.every((i) => i.status === "replied")).toBe(true);
  });

  it("matches inbound replies in 3 levels: quote -> single -> keyword -> ambiguous", () => {
    const clock = new Date(2026, 11, 16, 10, 0, 0).getTime();
    const { store, agent, chat } = setupStore(() => clock);

    const w = store.upsertReplyWatch({
      agentId: agent.id,
      chatId: chat.id,
      targetPlatformId: "u-yangyu",
      targetName: "羊羽",
      sentMessageIds: ["m-1", "plat-nav-1"],
      lineTaskId: "t-nav",
      summary: "移动端导航胶囊样式调整已提测",
      urgency: "normal",
      ackCompletes: false,
      maxChases: 2,
      nextCheckAt: clock + 60_000,
    });
    const merged = store.upsertReplyWatch({
      agentId: agent.id,
      chatId: chat.id,
      targetPlatformId: "u-yangyu",
      targetName: "羊羽",
      sentMessageIds: ["m-2", "plat-jenkins-2"],
      lineTaskId: "t-jenkins",
      summary: "Jenkins 打包构建卡住已修复",
      urgency: "urgent",
      ackCompletes: false,
      maxChases: 2,
      nextCheckAt: clock + 60_000,
    });

    // Level 1: quote match
    const byQuote = matchReplyWatchInbound(merged, {
      quotedIds: ["plat-nav-1"],
      text: "验证通过了",
      ackOnly: false,
    });
    expect(byQuote.kind).toBe("matched");
    if (byQuote.kind === "matched") {
      expect(byQuote.by).toBe("quote");
      expect(byQuote.item.lineTaskId).toBe("t-nav");
    }

    // Level 3: keyword match when no quote
    const byKeyword = matchReplyWatchInbound(merged, {
      quotedIds: [],
      text: "Jenkins 打包我测过了，现在正常了",
      ackOnly: false,
    });
    expect(byKeyword.kind).toBe("matched");
    if (byKeyword.kind === "matched") {
      expect(byKeyword.by).toBe("keyword");
      expect(byKeyword.item.lineTaskId).toBe("t-jenkins");
    }

    // Ambiguous on vague message
    const ambiguous = matchReplyWatchInbound(merged, {
      quotedIds: [],
      text: "好的我待会儿看下",
      ackOnly: false,
    });
    expect(ambiguous.kind).toBe("ambiguous");

    // Level 2: single active item matches automatically
    const secondItemId = merged.items[1]?.id ?? "";
    const singleWatch = store.closeReplyWatchItem(w.id, secondItemId, "replied");
    expect(singleWatch).toBeDefined();
    if (singleWatch) {
      const bySingle = matchReplyWatchInbound(singleWatch, {
        quotedIds: [],
        text: "没问题了",
        ackOnly: false,
      });
      expect(bySingle.kind).toBe("matched");
      if (bySingle.kind === "matched") {
        expect(bySingle.by).toBe("single");
        expect(bySingle.item.lineTaskId).toBe("t-nav");
      }
    }
  });

  it("chases within work hours and escalates to owner after maxChases", () => {
    // Wednesday 2026-12-16 09:00 local time
    let clock = new Date(2026, 11, 16, 9, 0, 0).getTime();
    const { store, agent, chat } = setupStore(() => clock);
    store.setDingConfig(agent.id, {
      replyWatch: { enabled: true, defaultUrgency: "urgent", maxChases: 1 },
    });

    const w = store.upsertReplyWatch({
      agentId: agent.id,
      chatId: chat.id,
      targetPlatformId: "u-yangyu",
      targetName: "羊羽",
      lineTaskId: "t-urgent",
      summary: "请确认发版单",
      urgency: "urgent",
      ackCompletes: false,
      maxChases: 1,
      nextCheckAt: clock + 60_000,
    });

    const woken: string[] = [];
    const scheduler = new ReplyWatchScheduler({
      store,
      isPaused: () => false,
      wakeAgent: (_id, body) => woken.push(body),
      now: () => clock,
      minIntervalMs: 0,
    });

    // 30 minutes later: below urgent 1h threshold -> backoff only, no wake
    clock += 30 * 60_000;
    scheduler.tick();
    expect(woken).toHaveLength(0);
    expect(store.replyWatch(w.id)?.backoffIndex).toBe(1);

    // 1h 05m after start (10:05, inside 09:00-12:00): due for 1st chase
    clock = new Date(2026, 11, 16, 10, 5, 0).getTime();
    store.updateReplyWatch(w.id, { nextCheckAt: clock - 1 });
    scheduler.tick();
    expect(woken).toHaveLength(1);
    expect(woken[0]).toContain("第 1/1 次催问");
    expect(store.replyWatch(w.id)?.chaseCount).toBe(1);
    expect(store.replyWatch(w.id)?.status).toBe("watching");

    // 2h 15m of work hours later (10:05->12:00 = 1h55m, 13:00->13:20 = 20m -> total 2h15m >= 2h) -> escalate!
    clock = new Date(2026, 11, 16, 13, 20, 0).getTime();
    store.updateReplyWatch(w.id, { nextCheckAt: clock - 1 });
    scheduler.tick();
    expect(woken).toHaveLength(2);
    expect(woken[1]).toContain("已自动停止继续催问");
    expect(store.replyWatch(w.id)?.status).toBe("chased_max");
  });

  it("auto-registers multi-item reply watches via Outbox.send()", async () => {
    const clock = new Date(2026, 11, 16, 10, 0, 0).getTime();
    const { store, agent, conn, chat } = setupStore(() => clock);
    const channel = fakeChannel();
    const outbox = new Outbox(store, (id) => (id === conn.id ? channel : undefined));

    const r1 = await outbox.send(agent.id, {
      chatId: chat.id,
      text: "@羊羽 导航胶囊改动好了，看下效果",
      lineTaskId: "t-nav",
    });
    expect(r1.state).toBe("sent");

    const r2 = await outbox.send(agent.id, {
      chatId: chat.id,
      text: "@羊羽 打包问题也修完了，帮复测一下",
      lineTaskId: "t-jenkins",
    });
    expect(r2.state).toBe("sent");

    const watches = store.replyWatches(agent.id, "watching");
    expect(watches).toHaveLength(1);
    const watch = watches[0];
    expect(watch?.targetPlatformId).toBe("u-yangyu");
    expect(watch?.items).toHaveLength(2);
    expect(watch?.items.map((i) => i.lineTaskId)).toEqual(["t-nav", "t-jenkins"]);
    expect(watch?.items[0]?.sentMessageIds).toContain("plat-msg-1");
    expect(watch?.items[1]?.sentMessageIds).toContain("plat-msg-2");
  });

  it("wakes the agent in real time when a watched target replies in a group without @ or quote", async () => {
    const prompts: string[] = [];
    currentRig = await rig(async (turn) => {
      prompts.push(turn.input);
    });
    const { mingle, channel, agentId, admin } = currentRig;

    // Seed group & contact by having the owner greet first so the group is admitted
    channel.receive({
      text: "@Alex hi",
      chat: { platformId: "g_watch", kind: "group", name: "联调群" },
      addressedToBot: true,
      mentioned: true,
    });
    await until(() => mingle.store.agentChats(agentId).some((c) => c.platformId === "g_watch"));
    const chat = mingle.store.agentChats(agentId).find((c) => c.platformId === "g_watch");
    if (!chat) throw new Error("expected g_watch chat");

    await admin("PUT", `/v1/admin/agents/${agentId}/ding-config`, {
      replyWatch: { enabled: true, defaultUrgency: "normal" },
    });
    mingle.store.setChatOutboundPolicy(chat.id, "auto");
    const connId = chat.connectionId;
    const targetContact = mingle.store.touchContact(connId, "u_yangyu", "羊羽");
    mingle.store.setContactAccess(targetContact.id, "allowed");

    const watch = mingle.store.upsertReplyWatch({
      agentId,
      chatId: chat.id,
      targetPlatformId: "u_yangyu",
      targetName: "羊羽",
      summary: "请确认移动端导航胶囊样式",
      urgency: "normal",
      ackCompletes: false,
      maxChases: 2,
      nextCheckAt: Date.now() + 60_000,
    });

    const beforeCount = prompts.length;
    // Target replies in the group WITHOUT @-ing or quoting the bot
    channel.receive({
      text: "导航胶囊样式我测过了，按钮位置偏右了 2px",
      sender: { id: "u_yangyu", name: "羊羽", isBot: false },
      chat: { platformId: "g_watch", kind: "group", name: "联调群" },
      addressedToBot: false,
      mentioned: false,
    });

    await until(() => prompts.length > beforeCount);
    expect(prompts.some((p) => p.includes("按钮位置偏右了 2px"))).toBe(true);
    expect(mingle.store.replyWatch(watch.id)?.status).toBe("replied");
  });

  it("does not spawn a phantom second item when main session sends a follow-up chase", async () => {
    const clock = new Date(2026, 11, 16, 10, 0, 0).getTime();
    const { store, agent, conn, chat } = setupStore(() => clock);
    const channel = fakeChannel();
    const outbox = new Outbox(store, (id) => (id === conn.id ? channel : undefined));

    // Line sends initial message -> 1 item
    await outbox.send(agent.id, {
      chatId: chat.id,
      text: "@羊羽 导航胶囊改动好了，请确认",
      lineTaskId: "t-nav",
    });
    // Main session sends a gentle chase (no lineTaskId, different text) -> merges into existing item!
    await outbox.send(agent.id, {
      chatId: chat.id,
      text: "@羊羽 辛苦抽空看下上面那条导航胶囊样式",
    });

    const watches = store.replyWatches(agent.id, "watching");
    expect(watches).toHaveLength(1);
    expect(watches[0]?.items).toHaveLength(1);
    expect(watches[0]?.items[0]?.lineTaskId).toBe("t-nav");
    expect(watches[0]?.items[0]?.sentMessageIds).toContain("plat-msg-1");
    expect(watches[0]?.items[0]?.sentMessageIds).toContain("plat-msg-2");

    // And a side-reply quoting another human (quotedDirection === "in") or an older message does not close it
    const watch = watches[0];
    if (!watch) throw new Error("expected watch");
    expect(
      matchReplyWatchInbound(watch, {
        quotedIds: ["some-human-msg"],
        quotedDirection: "in",
        text: "同意楼上",
        ackOnly: false,
        sentAt: clock + 5000,
      }).kind,
    ).toBe("none");
    expect(
      matchReplyWatchInbound(watch, {
        quotedIds: [],
        text: "旧消息回放",
        ackOnly: false,
        sentAt: clock - 60_000,
      }).kind,
    ).toBe("none");
  });
});

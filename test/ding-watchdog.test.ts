import { describe, expect, it } from "vitest";
import { DingWatchdog } from "../src/core/ding-watchdog.ts";
import { Store } from "../src/store/store.ts";

describe("DingWatchdog", () => {
  function setup(nowBox: { now: number }) {
    const store = new Store(":memory:", () => nowBox.now);
    const agent = store.createAgent({ name: "Alex", slug: "alex", harness: "antigravity" });
    const conn = store.createConnection({ agentId: agent.id, platform: "dingtalk-personal", secretRef: "sec_1" });
    const chat = store.upsertChat({
      connectionId: conn.id,
      platformId: "cid_group_1",
      kind: "group",
      name: "产品反馈群",
    });
    const inbound = store.insertInbound({
      chatId: chat.id,
      platformId: "m_in_1",
      senderId: "u1",
      senderName: "Alice",
      body: "@Alex 查一下两个问题",
      attachments: [],
      replyTo: null,
      triggers: true,
      held: false,
      createdAt: nowBox.now,
    });
    return { store, agent, conn, chat, inboundId: inbound?.id as string };
  }

  it("nudges once when all line tasks for a chat finished over grace period without a chat reply", () => {
    const clock = { now: 1_700_000_000_000 };
    const { store, agent, chat, inboundId } = setup(clock);
    const nudges: Array<{ agentId: string; prompt: string }> = [];
    const wokenLines: Array<{ taskId: string; prompt: string }> = [];

    const watchdog = new DingWatchdog({
      store,
      isPaused: () => false,
      isLineActive: () => false,
      wakeLine: (taskId, prompt) => wokenLines.push({ taskId, prompt }),
      wakeAgent: (agentId, prompt) => nudges.push({ agentId, prompt }),
      now: () => clock.now,
      minIntervalMs: 0,
    });

    const t1 = store.createLineTask({
      agentId: agent.id,
      title: "查接口日志",
      fromMessage: inboundId,
      fromChat: chat.id,
      brief: "check logs",
    });
    store.setTaskStatus(agent.id, t1.id, "done");
    store.updateLine(t1.id, { lineState: "ended", summary: "已定位是超时配置" });

    // Within 15 min grace window: do not nudge yet.
    clock.now += 10 * 60_000;
    expect(watchdog.tick(true)).toEqual({ wrapupsNudged: 0, linesWoken: 0 });

    // Past 15 min grace window: nudge once.
    clock.now += 6 * 60_000;
    expect(watchdog.tick(true)).toEqual({ wrapupsNudged: 1, linesWoken: 0 });
    expect(nudges).toHaveLength(1);
    expect(nudges[0]?.prompt).toContain("产品反馈群");
    expect(nudges[0]?.prompt).toContain("查接口日志");

    // Repeated tick does not spam duplicate wrap-up nudges.
    clock.now += 5 * 60_000;
    expect(watchdog.tick(true)).toEqual({ wrapupsNudged: 0, linesWoken: 0 });
    expect(nudges).toHaveLength(1);
  });

  it("skips wrap-up nudge when the agent already spoke or queued a draft after completion", () => {
    const clock = { now: 1_700_000_000_000 };
    const { store, agent, chat, inboundId } = setup(clock);
    const nudges: string[] = [];
    const watchdog = new DingWatchdog({
      store,
      isPaused: () => false,
      isLineActive: () => false,
      wakeLine: () => {},
      wakeAgent: (_id, p) => nudges.push(p),
      now: () => clock.now,
      minIntervalMs: 0,
    });

    const t1 = store.createLineTask({
      agentId: agent.id,
      title: "导出报表",
      fromMessage: inboundId,
      fromChat: chat.id,
      brief: "export",
    });
    store.setTaskStatus(agent.id, t1.id, "done");
    store.updateLine(t1.id, { lineState: "ended" });

    // Draft created after completion -> no nudge.
    clock.now += 1_000;
    store.insertDraft({
      agentId: agent.id,
      chatId: chat.id,
      replyTo: inboundId,
      body: "报表已准备好",
    });
    clock.now += 20 * 60_000;
    expect(watchdog.tick(true).wrapupsNudged).toBe(0);
    expect(nudges).toHaveLength(0);
  });

  it("wakes running lines that have no active runtime turn past the stalled grace period", () => {
    const clock = { now: 1_700_000_000_000 };
    const { store, agent, chat, inboundId } = setup(clock);
    const wokenLines: string[] = [];
    const watchdog = new DingWatchdog({
      store,
      isPaused: () => false,
      isLineActive: () => false,
      wakeLine: (taskId) => wokenLines.push(taskId),
      wakeAgent: () => {},
      now: () => clock.now,
      minIntervalMs: 0,
      stalledGraceMs: 60_000,
    });

    const t1 = store.createLineTask({
      agentId: agent.id,
      title: "长耗时排查",
      fromMessage: inboundId,
      fromChat: chat.id,
      brief: "investigate",
    });
    store.updateLine(t1.id, { lineState: "running" });

    // Within 60s stalled grace: skip.
    clock.now += 30_000;
    expect(watchdog.tick(true).linesWoken).toBe(0);

    // Past 60s stalled grace: wake once.
    clock.now += 40_000;
    expect(watchdog.tick(true).linesWoken).toBe(1);
    expect(wokenLines).toEqual([t1.id]);

    // Deduplicated on next tick.
    clock.now += 40_000;
    expect(watchdog.tick(true).linesWoken).toBe(0);
  });
});

import { describe, expect, it } from "vitest";
import type { DwsRunner } from "../src/channels/dingtalk-personal/dws-cli.ts";
import { DingExtraSources } from "../src/core/extra-sources.ts";
import { Store } from "../src/store/store.ts";

function fakeRunner(responses: { minutes: () => unknown; todos: () => unknown; calls: string[][] }): DwsRunner {
  return {
    findBinary: async () => "/opt/homebrew/bin/dws",
    execJson: async <T = unknown>(args: readonly string[]): Promise<T> => {
      responses.calls.push([...args]);
      if (args[0] === "minutes") return responses.minutes() as T;
      if (args[0] === "todo") return responses.todos() as T;
      return {} as T;
    },
    spawnStream: () => {
      throw new Error("unexpected spawnStream");
    },
  };
}

describe("DingExtraSources read-only patrol", () => {
  it("seeds historical backlog silently on first run, then alerts only on new minutes and todos", async () => {
    // Wednesday 2026-12-16 10:00
    let clock = new Date(2026, 11, 16, 10, 0, 0).getTime();
    const store = new Store(":memory:", () => clock);
    const agent = store.createAgent({ name: "小满", slug: "xiaoman", harness: "codex" });
    store.createConnection({ agentId: agent.id, platform: "dingtalk-personal", secretRef: "dws:default" });
    store.setDingConfig(agent.id, {
      extraSources: { minutesIntervalMinutes: 30, todoIntervalMinutes: 30 },
    });

    const minuteList = [
      {
        taskUuid: "min-old-1",
        title: "昨天周会录音",
        startTime: clock - 24 * 3_600_000,
        url: "https://shanji.dingtalk.com/app/transcribes/min-old-1",
      },
      {
        taskUuid: "min-recent-1",
        title: "刚刚产品评审",
        startTime: clock - 20 * 60_000,
        url: "https://shanji.dingtalk.com/app/transcribes/min-recent-1",
      },
    ];
    const todoList = [
      {
        taskId: "todo-old-1",
        subject: "历史积压待办",
        dueTime: clock - 10 * 86_400_000,
        priority: 20,
      },
    ];

    const calls: string[][] = [];
    const woken: string[] = [];
    const patrol = new DingExtraSources({
      store,
      isPaused: () => false,
      wakeAgent: (_id, body) => woken.push(body),
      dws: fakeRunner({
        minutes: () => ({ ok: true, data: { minutes: minuteList } }),
        todos: () => ({ ok: true, data: { todos: todoList } }),
        calls,
      }),
      now: () => clock,
    });

    // First run: recent minute (<2h) is reported; old minute & old todo backlog are silently seeded.
    await patrol.tick();
    expect(woken).toHaveLength(1);
    expect(woken[0]).toContain("刚刚产品评审");
    expect(woken[0]).not.toContain("昨天周会录音");

    // 10 minutes later: throttled (< 30 min interval), no new CLI calls.
    clock += 10 * 60_000;
    const prevCalls = calls.length;
    await patrol.tick();
    expect(calls.length).toBe(prevCalls);

    // 31 minutes after first run: add one new minute and one new todo -> both reported once!
    clock += 25 * 60_000;
    minuteList.unshift({
      taskUuid: "min-new-2",
      title: "联调排查会议",
      startTime: clock - 5 * 60_000,
      url: "https://shanji.dingtalk.com/app/transcribes/min-new-2",
    });
    todoList.unshift({
      taskId: "todo-new-2",
      subject: "确认广汽发版清单",
      dueTime: clock + 2 * 3_600_000,
      priority: 30,
    });

    await patrol.tick();
    expect(woken).toHaveLength(3);
    expect(woken.some((m) => m.includes("联调排查会议"))).toBe(true);
    expect(woken.some((m) => m.includes("确认广汽发版清单"))).toBe(true);

    // Next cycle with same items -> deduplicated via persisted SQLite table, zero new wakes.
    clock += 35 * 60_000;
    await patrol.tick();
    expect(woken).toHaveLength(3);
  });

  it("respects workHoursOnly and disabled intervals (0)", async () => {
    // Wednesday 2026-12-16 21:00 (outside 09:00-12:00 / 13:00-18:00)
    const clock = new Date(2026, 11, 16, 21, 0, 0).getTime();
    const store = new Store(":memory:", () => clock);
    const agent = store.createAgent({ name: "小满", slug: "xiaoman", harness: "codex" });
    store.createConnection({ agentId: agent.id, platform: "dingtalk-personal", secretRef: "dws:default" });
    store.setDingConfig(agent.id, {
      listen: { workHoursOnly: true },
      extraSources: { minutesIntervalMinutes: 30, todoIntervalMinutes: 30 },
    });

    const calls: string[][] = [];
    const patrol = new DingExtraSources({
      store,
      isPaused: () => false,
      wakeAgent: () => {},
      dws: fakeRunner({
        minutes: () => ({ ok: true, data: { minutes: [] } }),
        todos: () => ({ ok: true, data: { todos: [] } }),
        calls,
      }),
      now: () => clock,
    });

    await patrol.tick();
    expect(calls).toHaveLength(0);
  });

  it("fails closed on malformed or ok=false payloads without poisoning baseline dedup", async () => {
    let clock = new Date(2026, 11, 16, 10, 0, 0).getTime();
    const store = new Store(":memory:", () => clock);
    const agent = store.createAgent({ name: "小满", slug: "xiaoman", harness: "codex" });
    store.createConnection({ agentId: agent.id, platform: "dingtalk-personal", secretRef: "dws:default" });
    store.setDingConfig(agent.id, {
      extraSources: { minutesIntervalMinutes: 0, todoIntervalMinutes: 30 },
    });

    let healthy = false;
    const calls: string[][] = [];
    const woken: string[] = [];
    const patrol = new DingExtraSources({
      store,
      isPaused: () => false,
      wakeAgent: (_id, body) => woken.push(body),
      dws: fakeRunner({
        minutes: () => ({ ok: true, data: { minutes: [] } }),
        todos: () =>
          healthy
            ? {
                ok: true,
                data: { todos: [{ taskId: "todo-old-1", subject: "历史待办", dueTime: null, priority: 20 }] },
              }
            : { ok: false, error: "token_expired" },
        calls,
      }),
      now: () => clock,
    });

    // First run returns ok=false -> must NOT write baseline sentinel.
    await patrol.tick();
    expect(woken).toHaveLength(0);
    expect(store.patrolSeenIds(agent.id, "todo").size).toBe(0);

    // Next healthy run establishes clean baseline silently -> historical todo is NOT reported as new!
    clock += 35 * 60_000;
    healthy = true;
    await patrol.tick();
    expect(woken).toHaveLength(0);
    expect(store.patrolSeenIds(agent.id, "todo").has("todo-old-1")).toBe(true);
  });
});

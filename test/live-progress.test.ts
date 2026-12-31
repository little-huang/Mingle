import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelConnection } from "../src/channels/channel.ts";
import { redact } from "../src/core/lines.ts";
import { baseName, LiveReplies, stepTarget, toolSubject } from "../src/core/live.ts";
import { messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

/** Progress cards people can believe (MING-303): what each step works on, the count, the line's word. */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const env = (t: ScriptedTurn) => t.options.env as Record<string, string>;
const isLine = (t: ScriptedTurn) => /[\\/]lines[\\/]/.test(String(t.options.cwd));
const taskOf = (input: string) => input.match(/\[task=(t\w+)/)?.[1] as string;
const fromOf = (input: string) => input.match(/\[task=t\w+ from=(m\w+)/)?.[1] as string;

describe("what a step shows", () => {
  it("names files by their last part only, Unix or Windows", () => {
    const unix = toolSubject(JSON.stringify({ file_path: "/Users/yu/project/docs/需求文档_V1.2.docx" }));
    expect(stepTarget("read", unix, true)).toBe("需求文档_V1.2.docx");
    expect(stepTarget("edit", unix, false)).toBe("需求文档_V1.2.docx");
    const windows = toolSubject(JSON.stringify({ path: "C:\\Users\\yu\\work\\crm-schema.json" }));
    expect(stepTarget("edit", windows, false)).toBe("crm-schema.json");
    expect(baseName("C:\\Users\\yu\\dir\\")).toBe("dir");
    // A patch names its file inside.
    const patch = toolSubject(JSON.stringify({ input: "*** Begin Patch\n*** Update File: /home/me/src/a.ts\n@@" }));
    expect(stepTarget("edit", patch, false)).toBe("a.ts");
  });

  it("shows only the host of a URL", () => {
    const subject = toolSubject(JSON.stringify({ url: "https://open.feishu.cn/open-apis/bitable/v1/apps?token=x" }));
    expect(stepTarget("web", subject, true)).toBe("open.feishu.cn");
    expect(stepTarget("web", subject, false)).toBe("open.feishu.cn");
  });

  it("takes the session's secrets out before anything is cut or shown", () => {
    const secret = "sk-live-abcdef123456";
    const clean = (text: string) => redact(text, [secret]);
    const subject = toolSubject(JSON.stringify({ command: `curl -H "Bearer ${secret}" https://x.dev` }), clean);
    const shown = stepTarget("command", subject, true) ?? "";
    expect(shown).not.toContain(secret);
    expect(shown).not.toContain("abcdef");
    expect(stepTarget("search", toolSubject(JSON.stringify({ pattern: secret }), clean), true)).toBe("••••");
  });

  it("shows a command in the owner's direct chat, and only its program elsewhere", () => {
    const cmd = (command: string) => toolSubject(JSON.stringify({ command }));
    const node = cmd("cd /Users/yu/work/crm && FOO=bar node /Users/yu/work/crm/scripts/create-bitable.mjs --dry");
    expect(stepTarget("command", node, true)).toBe("node create-bitable.mjs --dry");
    expect(stepTarget("command", node, false)).toBe("node");
    const wrapped = cmd("bash -lc 'pnpm test 2>&1 | tail -20'");
    expect(stepTarget("command", wrapped, true)).toBe("pnpm test");
    expect(stepTarget("command", wrapped, false)).toBe("pnpm");
    const absolute = cmd("/usr/local/bin/python3 /Users/yu/x/run.py");
    expect(stepTarget("command", absolute, true)).toBe("python3 run.py");
    expect(stepTarget("command", absolute, false)).toBe("python3");
    expect(stepTarget("command", cmd("gh pr view 258"), true)).toBe("gh pr view 258");
    // Codex sends the command as words.
    expect(stepTarget("command", toolSubject(JSON.stringify({ cmd: ["git", "status"] })), false)).toBe("git");
    // ...also wrapped in a shell, as an argument list: the wrapper is not the program.
    const words = toolSubject(JSON.stringify({ command: ["bash", "-lc", "cd /Users/yu/x && git status"] }));
    expect(stepTarget("command", words, true)).toBe("git status");
    expect(stepTarget("command", words, false)).toBe("git");
    // Long commands are cut, on one line.
    const long = stepTarget("command", cmd(`echo ${"word ".repeat(30)}`), true) ?? "";
    expect([...long].length).toBeLessThanOrEqual(40);
    expect(long.endsWith("…")).toBe(true);
  });

  it("shows a search in the owner's direct chat, and only a file name elsewhere", () => {
    const subject = toolSubject(JSON.stringify({ pattern: "customer_id", path: "/Users/yu/work/crm/src" }));
    expect(stepTarget("search", subject, true)).toBe("customer_id");
    expect(stepTarget("search", subject, false)).toBe("src");
    expect(stepTarget("search", toolSubject(JSON.stringify({ pattern: "secret plans" })), false)).toBeUndefined();
  });

  it("keeps backticks and line breaks out of the card", () => {
    const subject = toolSubject(JSON.stringify({ command: "echo `whoami`\nrm -rf x" }));
    const shown = stepTarget("command", subject, true) ?? "";
    expect(shown).not.toContain("`");
    expect(shown).not.toContain("\n");
  });
});

describe("the card", () => {
  it("counts steps, gives each target its own line, and joins only the same step on the same target", () => {
    let now = 0;
    const replies = new LiveReplies(
      () => {},
      () => now,
    );
    now = 258_000;
    const text = replies.render({
      lang: "zh",
      startedAt: 0,
      working: true,
      done: 14,
      started: 15,
      lastStepAt: now - 5_000,
      progress: "已建好客户与商机表，正在配置仪表盘视图",
      steps: [
        { kind: "read", target: "需求文档_V1.2.docx", count: 1 },
        { kind: "edit", target: "crm-schema.json", count: 1 },
        { kind: "command", target: "node create-bitable.mjs", count: 3 },
        { kind: "command", target: "node verify-views.mjs", count: 1 },
      ],
    });
    expect(text).toBe(
      [
        "**正在处理** · 4 分 18 秒 · 已完成 14 步",
        "",
        "进展：已建好客户与商机表，正在配置仪表盘视图",
        "",
        "- 查看文件 · `需求文档_V1.2.docx`",
        "- 修改文件 · `crm-schema.json`",
        "- 运行命令 · `node create-bitable.mjs` ×3",
        "- 运行命令 · `node verify-views.mjs`…",
      ].join("\n"),
    );
  });

  it("says when one step has been running for minutes", () => {
    let now = 0;
    const replies = new LiveReplies(
      () => {},
      () => now,
    );
    now = 400_000;
    const entry = {
      lang: "en" as const,
      startedAt: 0,
      working: true,
      done: 2,
      started: 3,
      lastStepAt: 400_000 - 190_000,
      steps: [{ kind: "command" as const, target: "pnpm test", count: 1 }],
    };
    expect(replies.render(entry)).toBe(
      "**Working** · 6m 40s · 2 steps\n\n- Running a command · `pnpm test` (3m on this step…)",
    );
    // Finished: no longer "on this step".
    expect(replies.render({ ...entry, done: 3 })).toBe(
      "**Working** · 6m 40s · 3 steps\n\n- Running a command · `pnpm test`…",
    );
    // Under two minutes: nothing said.
    expect(replies.render({ ...entry, lastStepAt: 400_000 - 100_000 })).toContain("`pnpm test`…");
  });

  it("leads a background task's card with its title", () => {
    let now = 0;
    const replies = new LiveReplies(
      () => {},
      () => now,
    );
    now = 10_000;
    const entry = { lang: "zh" as const, startedAt: 0, working: true, steps: [], title: "按 V1.2 文档实现 CRM" };
    expect(replies.render(entry)).toBe("**正在处理：按 V1.2 文档实现 CRM** · 10 秒");
  });

  function fakeConnection(updates: string[], finals: string[]): ChannelConnection {
    return {
      send: async () => ({ kind: "sent", platformId: "p" }),
      react: async () => {},
      startLive: async () => ({
        platformId: "card-1",
        update: async (md: string) => {
          updates.push(md);
        },
        finish: async (md: string) => {
          finals.push(md);
          return { kind: "sent", platformId: "card-1" };
        },
      }),
    } as unknown as ChannelConnection;
  }

  it("shows the line's word, merges a step's late target, stops the clock to wait, and keeps it waiting", async () => {
    vi.useFakeTimers();
    try {
      const updates: string[] = [];
      const finals: string[] = [];
      let now = 0;
      const replies = new LiveReplies(
        () => {},
        () => now,
      );
      replies.open({
        messageId: "m1",
        agentId: "a1",
        scope: "line:t1",
        platform: "feishu",
        chat: { platformId: "dm-1", kind: "dm" },
        platformMessageId: "om_1",
        senderId: "ou_1",
        connection: fakeConnection(updates, finals),
        ownerDm: true,
      });
      now = 4_000;
      // The command's input comes after it started (streamed), and then it ends.
      replies.activity("line:t1", "tool", "Bash");
      replies.step("line:t1", "input", "Bash", toolSubject(JSON.stringify({ command: "pnpm test" })));
      replies.step("line:t1", "end", "Bash", toolSubject(JSON.stringify({ command: "pnpm test" })));
      replies.activity("line:t1", "tool", "Bash", toolSubject(JSON.stringify({ command: "pnpm test" })));
      replies.step("line:t1", "end", "Bash");
      replies.progress("line:t1", "Found the cause");
      await vi.advanceTimersByTimeAsync(1_100);
      expect(updates.at(-1)).toBe(
        "**正在处理** · 4 秒 · 已完成 2 步\n\n进展：Found the cause\n\n- 运行命令 · `pnpm test` ×2…",
      );

      replies.wait("line:t1", "Sam to approve the permissions");
      await vi.advanceTimersByTimeAsync(1_100);
      const waiting = "**等待你回复** · 已完成 2 步\n\n需要确认：Sam to approve the permissions";
      expect(updates.at(-1)).toBe(waiting);
      // The clock stays stopped.
      const count = updates.length;
      now = 60_000;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(updates.length).toBe(count);

      // The line rests while it waits: the card stays as it is, no "no reply yet".
      replies.settle("m1", "asked");
      await vi.advanceTimersByTimeAsync(10);
      expect(finals).toEqual([waiting]);
      // Replies to the card still find what it answered.
      expect(replies.answering("a1", "dm-1", "card-1")).toBe("m1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes as stopped short, not as unanswered, when the line rests with nothing to wait for", async () => {
    vi.useFakeTimers();
    try {
      const finals: string[] = [];
      const replies = new LiveReplies();
      replies.open({
        messageId: "m1",
        agentId: "a1",
        scope: "line:t1",
        platform: "telegram",
        chat: { platformId: "dm-1", kind: "dm" },
        platformMessageId: "1",
        senderId: "u1",
        connection: fakeConnection([], finals),
      });
      replies.settle("m1", "stalled");
      await vi.advanceTimersByTimeAsync(10);
      expect(finals).toEqual(["*Stopped before finishing. Reply here and I'll pick it up.*"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows only the program of a command in a group", async () => {
    vi.useFakeTimers();
    try {
      const updates: string[] = [];
      const replies = new LiveReplies();
      replies.open({
        messageId: "m1",
        agentId: "a1",
        platform: "telegram",
        chat: { platformId: "-100", kind: "group" },
        platformMessageId: "1",
        senderId: "u1",
        connection: fakeConnection(updates, []),
        ownerDm: false,
      });
      replies.activity(
        "a1",
        "tool",
        "Bash",
        toolSubject(JSON.stringify({ command: "node /Users/me/secret-plan.mjs" })),
      );
      await vi.advanceTimersByTimeAsync(1_100);
      expect(updates.at(-1)).toContain("- Running a command · `node`…");
      expect(updates.join("\n")).not.toContain("secret-plan");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a background task's own card", () => {
  it("opens in a direct chat after the acknowledgement, shows the line's steps and word, and becomes its answer", async () => {
    let task = "";
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const acked = Promise.withResolvers<void>();
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          task = taskOf(t.input);
          await acked.promise;
          await t.tool("Read", JSON.stringify({ file_path: "/Users/me/docs/spec-v1.2.docx" }));
          await runCli(env(t), ["task", "status", "Read the spec, building the schema"]);
          await t.tool("Bash", JSON.stringify({ command: "node /Users/me/work/create-bitable.mjs" }), () => gate);
          await runCli(env(t), ["message", "reply", fromOf(t.input)], "The CRM is ready.");
          await runCli(env(t), ["task", "done", task], "Built it.");
          return;
        }
        for (const id of messageIds(t.input)) {
          await runCli(env(t), ["task", "run", "Build the CRM", "--from", id], "Build it from the spec.");
          await runCli(env(t), ["message", "reply", id], "On it.");
          acked.resolve();
        }
      },
      { live: true, owner: "u1" },
    );
    const { channel } = current;
    const dm = { platformId: "dm-u1", kind: "dm" as const, name: "Zhang San" };
    const asked = channel.receive({ chat: dm, text: "Build the CRM from the spec" });

    // The main session's card turns into the acknowledgement; the task gets a card of its own.
    await until(() => channel.lives.some((l) => l.final === "On it."));
    const card = await until(() => channel.lives.filter((l) => l.replyTo === asked.platformId)[1]);
    await until(() =>
      card.updates.some(
        (u) => u.includes("`node create-bitable.mjs`") && u.includes("Read the spec, building the schema"),
      ),
    );
    const frame = card.updates.find((u) => u.includes("`node create-bitable.mjs`")) as string;
    expect(frame).toMatch(/^\*\*Working: Build the CRM/);
    expect(frame).toContain("- Reading files · `spec-v1.2.docx`");
    expect(frame).toContain("Progress: Read the spec, building the schema");
    expect(card.updates.join("\n")).not.toContain("/Users/");

    release();
    await until(() => card.final === "The CRM is ready.");
    // No other message, and no second card after the answer.
    expect(channel.sent.filter((m) => m.text === "The CRM is ready.")).toHaveLength(0);
    await until(() => current?.mingle.store.taskById(task)?.status === "done");
    expect(channel.lives.filter((l) => l.replyTo === asked.platformId)).toHaveLength(2);
  });

  it("freezes into a waiting card on task wait, and a reply to that card wakes the line", async () => {
    let task = "";
    const line: string[] = [];
    const acked = Promise.withResolvers<void>();
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          line.push(t.input);
          if (t.input.includes("[task=")) {
            task = taskOf(t.input);
            await acked.promise;
            await t.tool("Bash", JSON.stringify({ command: "gh pr view 258" }));
            await runCli(env(t), ["task", "wait", "Approve the Feishu permissions"]);
            return;
          }
          await runCli(env(t), ["task", "done", task], "Done.");
          return;
        }
        for (const id of messageIds(t.input)) {
          await runCli(env(t), ["task", "run", "Set up the base", "--from", id], "Set it up.");
          await runCli(env(t), ["message", "reply", id], "On it.");
          acked.resolve();
        }
      },
      { live: true },
    );
    const { channel, mingle } = current;
    const dm = { platformId: "dm-u1", kind: "dm" as const, name: "Zhang San" };
    const asked = channel.receive({ chat: dm, text: "Set up the base" });
    const card = await until(() => channel.lives.filter((l) => l.replyTo === asked.platformId)[1]);
    await until(() => card.final !== undefined);
    expect(card.final).toBe("**Waiting for your reply** · 1 step\n\nNeeds from you: Approve the Feishu permissions");
    await until(() => mingle.store.taskById(task)?.lineState === "idle");

    // Not someone else's "gh pr view" in a stranger's chat: this is not the owner's direct chat.
    expect(card.updates.join("\n")).toContain("`gh`");
    expect(card.updates.join("\n")).not.toContain("pr view");

    channel.receive({ chat: dm, text: "approved", replyTo: card.platformId });
    await until(() => line.some((i) => i.includes("approved")));
    await until(() => mingle.store.taskById(task)?.status === "done");
  });

  it("opens no card of its own where the work gets a thread", async () => {
    let task = "";
    current = await rig(
      async (t) => {
        if (isLine(t)) {
          task = taskOf(t.input);
          await t.tool("Bash", JSON.stringify({ command: "ls" }));
          await runCli(env(t), ["message", "reply", fromOf(t.input)], "Done.");
          await runCli(env(t), ["task", "done", task], "Done.");
          return;
        }
        for (const id of messageIds(t.input)) {
          await runCli(env(t), ["task", "run", "List", "--from", id], "List.");
          await runCli(env(t), ["message", "reply", id], "On it.");
        }
      },
      { live: true },
    );
    const { channel, mingle } = current;
    channel.threads = true;
    const asked = channel.receive({ text: "@Alex list things" });
    await until(() => task && mingle.store.taskById(task)?.status === "done");
    expect(channel.lives.filter((l) => l.replyTo === asked.platformId)).toHaveLength(1);
  });
});

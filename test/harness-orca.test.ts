import { defaultRuntimes, type Runtime } from "@botiverse/oar";
import { describe, expect, it, vi } from "vitest";
import { oarHarness } from "../src/harness/harness.ts";
import {
  buildOrcaModels,
  buildOrcaPrimer,
  extractInboundRefs,
  formatOrcaBotTarget,
  type MingleBridgeApi,
  type OrcaCliRunner,
  type OrcaInboxMessage,
  orcaHarness,
  orcaSendTargetArgs,
  parseBridgeReplies,
  parseOrcaBotTarget,
} from "../src/harness/orca.ts";

const LOCAL_ENV = {
  MINGLE_API: "http://127.0.0.1:4321",
  MINGLE_TOKEN: "secret-mingle-token-xyz",
  MINGLE_CLI: "/usr/local/bin/mingle",
};

interface DeferredWait {
  resolve: (messages: readonly OrcaInboxMessage[]) => void;
  reject: (err: Error) => void;
  onKeepalive: () => void;
  signal: AbortSignal;
}

function createFakeOrcaCli(opts: {
  installed?: boolean;
  running?: boolean;
  version?: string;
  roster?: Record<string, unknown>;
  chats?: { id: string; title: string; closed?: boolean }[];
  onSend?: (
    args: readonly string[],
    stdin: string | undefined,
    callIndex: number,
  ) => { ok: boolean; result?: unknown; error?: unknown };
}) {
  const execCalls: { args: readonly string[]; stdin?: string }[] = [];
  const waits: DeferredWait[] = [];
  let sendCount = 0;

  const cli: OrcaCliRunner = {
    findExecutable: () => (opts.installed === false ? null : "/usr/local/bin/orca"),
    async exec(_bin, args, options) {
      execCalls.push({ args, ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}) });
      if (args[0] === "status") {
        if (opts.running === false) {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { runtime: { reachable: false, appVersion: opts.version ?? "1.4.315" } },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { runtime: { reachable: true, state: "ready", appVersion: opts.version ?? "1.4.315" } },
          }),
          stderr: "",
        };
      }
      if (args[0] === "bot" && args[1] === "list") {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: opts.roster ?? {
              bots: [
                { id: "bot-local-1", name: "项目经理", agent: "antigravity", paused: false },
                { id: "bot-local-paused", name: "旧助手", agent: "codex", paused: true },
                {
                  id: "bot-srv-1",
                  name: "研发助手",
                  agent: "codex",
                  paused: false,
                  server: { name: "prod-mac", on: "prod-mac" },
                },
              ],
              clients: [
                {
                  name: "同事的 MacBook",
                  onClient: "inst_abc123",
                  bots: [{ id: "bot-client-1", name: "产品助手" }],
                },
              ],
              unreachable: [{ name: "离线测试机" }],
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "bot" && args[1] === "chats") {
        return {
          stdout: JSON.stringify({ ok: true, result: { chats: opts.chats ?? [] } }),
          stderr: "",
        };
      }
      if (args[0] === "terminal" && args[1] === "create") {
        return {
          stdout: JSON.stringify({ ok: true, result: { terminal: { handle: "term_bridge_1" } } }),
          stderr: "",
        };
      }
      if (args[0] === "terminal" && args[1] === "close") {
        return { stdout: JSON.stringify({ ok: true, result: { close: { handle: "term_bridge_1" } } }), stderr: "" };
      }
      if (args[0] === "orchestration" && args[1] === "send") {
        sendCount++;
        const custom = opts.onSend?.(args, options?.stdin, sendCount);
        if (custom) return { stdout: JSON.stringify(custom), stderr: "" };
        return { stdout: JSON.stringify({ ok: true, result: { messageId: `req-${sendCount}` } }), stderr: "" };
      }
      throw new Error(`Unexpected orca command: ${args.join(" ")}`);
    },
    async waitCheck(_bin, _handle, _timeoutMs, { signal, onKeepalive }) {
      return await new Promise<readonly OrcaInboxMessage[]>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        const entry: DeferredWait = { resolve, reject, onKeepalive, signal };
        waits.push(entry);
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  };

  return { cli, execCalls, waits };
}

function createFakeBridgeApi() {
  const hasReplied = vi.fn<MingleBridgeApi["hasReplied"]>(async () => false);
  const reply = vi.fn<MingleBridgeApi["reply"]>(async () => {});
  const send = vi.fn<MingleBridgeApi["send"]>(async () => {});
  return { api: { hasReplied, reply, send } satisfies MingleBridgeApi, hasReplied, reply, send };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("orca target & model mapping", () => {
  it("round-trips local, paired server, and paired computer targets", () => {
    const localTarget = { kind: "local" as const, botId: "b1" };
    const serverTarget = { kind: "server" as const, serverOn: "team mac/01", botId: "b2" };
    const clientTarget = { kind: "client" as const, clientId: "inst_99", botId: "b3" };
    for (const target of [localTarget, serverTarget, clientTarget]) {
      const encoded = formatOrcaBotTarget(target);
      expect(parseOrcaBotTarget(encoded)).toEqual(target);
    }
    expect(orcaSendTargetArgs(localTarget)).toEqual(["--to", "bot:b1"]);
    expect(orcaSendTargetArgs(serverTarget)).toEqual(["--on", "team mac/01", "--to", "bot:b2"]);
    expect(orcaSendTargetArgs(clientTarget)).toEqual(["--on-client", "inst_99", "--to", "bot:b3"]);
    expect(parseOrcaBotTarget("unreachable:offline-host")).toBe("unreachable");
  });

  it("maps local, paired server, paired computer, and unreachable servers into Mingle models", () => {
    const models = buildOrcaModels({
      bots: [
        { id: "paused-1", name: "暂停中", agent: "codex", paused: true },
        { id: "local-1", name: "项目经理", agent: "antigravity", paused: false },
        {
          id: "srv-1",
          name: "后端助手",
          agent: "codex",
          paused: false,
          server: { name: "CI Mac", on: "ci-mac" },
        },
      ],
      clients: [
        {
          name: "产品同事的Mac",
          onClient: "inst_colleague",
          bots: [{ id: "cli-1", name: "产品Bot" }],
        },
      ],
      unreachable: [{ name: "休眠电脑" }],
    });

    expect(models).toEqual([
      { id: "bot:paused-1", name: "暂停中 (codex)", disabled: "Paused in Orca" },
      { id: "bot:local-1", name: "项目经理 (antigravity)", isDefault: true },
      { id: "on:ci-mac/bot:srv-1", name: "后端助手 (codex)", provider: "CI Mac" },
      { id: "client:inst_colleague/bot:cli-1", name: "产品Bot", provider: "产品同事的Mac" },
      {
        id: "unreachable:%E4%BC%91%E7%9C%A0%E7%94%B5%E8%84%91",
        name: "休眠电脑",
        provider: "offline",
        disabled: "Paired Orca server is not reachable now",
      },
    ]);
  });

  it("extracts inbound message refs and parses single / multi / sentinel bridge replies", () => {
    const refs = extractInboundRefs(
      '[msg=m1 chat=c1 im=dingtalk group="项目群" from="小黄"]\n帮我查一下\n\n[msg=m2 chat=c1 im=dingtalk group="项目群" from="小李"]\n顺便看下日志',
    );
    expect(refs).toEqual([
      { messageId: "m1", chatId: "c1" },
      { messageId: "m2", chatId: "c1" },
    ]);
    expect(parseBridgeReplies("DONE", refs)).toEqual([]);
    expect(parseBridgeReplies("NO_REPLY", refs)).toEqual([]);
    expect(parseBridgeReplies("查完了，没问题", refs)).toEqual([{ messageId: "m2", text: "查完了，没问题" }]);
    expect(parseBridgeReplies("[reply:m1] 第一条答复\n[reply:m2] 第二条答复", refs)).toEqual([
      { messageId: "m1", text: "第一条答复" },
      { messageId: "m2", text: "第二条答复" },
    ]);
  });

  it("never puts local MINGLE_TOKEN or 127.0.0.1 into remote paired bot primers", () => {
    const localPrimer = buildOrcaPrimer(
      { kind: "local", botId: "b1" },
      "## Role\nBe helpful.\n# Mingle CLI\nrun mingle",
      LOCAL_ENV,
    );
    expect(localPrimer).toContain("secret-mingle-token-xyz");
    expect(localPrimer).toContain("http://127.0.0.1:4321");

    const remotePrimer = buildOrcaPrimer(
      { kind: "client", clientId: "inst_1", botId: "b2" },
      "## Role\nBe helpful.\n# Mingle CLI\nrun mingle",
      LOCAL_ENV,
    );
    expect(remotePrimer).toContain("## Role");
    expect(remotePrimer).toContain("NO_REPLY");
    expect(remotePrimer).not.toContain("secret-mingle-token-xyz");
    expect(remotePrimer).not.toContain("127.0.0.1");
    expect(remotePrimer).not.toContain("# Mingle CLI");
  });
});

describe("orcaHarness lifecycle and remote security", () => {
  it("reports catalog, version, icon, and remote + local models through oarHarness", async () => {
    const { cli } = createFakeOrcaCli({ installed: true, running: true, version: "1.4.315" });
    const claude: Runtime = {
      ...defaultRuntimes.require("claude"),
      installation: async () => ({ kind: "available", via: "executable", command: "claude", version: "2.1.0" }),
    };
    const harness = oarHarness(
      {
        require: (id) => {
          if (id !== "claude") throw new Error("not offered");
          return claude;
        },
        list: () => [claude],
      },
      { orca: orcaHarness({ cli }) },
    );

    const list = await harness.available();
    expect(list.map((h) => h.id)).toEqual(["claude", "orca"]);
    const orcaInfo = list.find((h) => h.id === "orca");
    expect(orcaInfo?.version).toBe("1.4.315");
    expect(orcaInfo?.noEnv).toBe(true);
    expect(orcaInfo?.icon?.light).toContain("data:image/svg+xml");

    const models = await harness.models?.("orca");
    expect(models?.kind).toBe("ok");
    if (models?.kind === "ok") {
      expect(models.models.map((m) => m.id)).toEqual([
        "bot:bot-local-1",
        "bot:bot-local-paused",
        "on:prod-mac/bot:bot-srv-1",
        "client:inst_abc123/bot:bot-client-1",
        "unreachable:%E7%A6%BB%E7%BA%BF%E6%B5%8B%E8%AF%95%E6%9C%BA",
      ]);
    }
    expect(harness.acceptsEnv?.("orca")).toBe(false);
    expect(await harness.signInState?.("orca")).toEqual({ kind: "signed_in", account: "orca:local" });
  });

  it("marks Orca disabled when desktop app is not running", async () => {
    const { cli } = createFakeOrcaCli({ installed: true, running: false });
    const harness = orcaHarness({ cli });
    const [status] = (await harness.catalog?.()) ?? [];
    expect(status?.installed).toBe(true);
    expect(status?.disabled?.code).toBe("orca_not_running");
    expect(await harness.models?.("orca")).toEqual({ kind: "unauthenticated" });
  });

  it("runs local bot turn, reuses dedicated Orca chat, skips bridge when DONE, and cleans up bridge terminal", async () => {
    const { cli, execCalls, waits } = createFakeOrcaCli({ installed: true, running: true });
    const bridge = createFakeBridgeApi();
    const harness = orcaHarness({ cli, bridgeApi: bridge.api });

    const started = vi.fn();
    const ended = vi.fn();
    const progress = vi.fn();
    const session = await harness.open(
      {
        harness: "orca",
        model: "bot:bot-local-1",
        cwd: "/tmp/agent-home",
        appendSystemPrompt: "## Role\nLocal helper",
        env: LOCAL_ENV,
      },
      { onTurnStarted: started, onTurnEnded: ended, onActivity: vi.fn(), onProgress: progress },
    );

    const r1 = await session.deliver("[msg=m1 chat=c1 im=dingtalk]\n你好", "in-1");
    expect(r1.outcome).toBe("prompted");
    expect(started).toHaveBeenCalledTimes(1);

    // Keepalive refreshes progress without ending the turn.
    waits[0]?.onKeepalive();
    expect(progress).toHaveBeenCalledTimes(1);

    // Local bot already sent via mingle CLI and acknowledges with DONE.
    waits[0]?.resolve([
      {
        thread_id: "req-1",
        from_handle: "orca_session_id:chat-uuid-77",
        body: "DONE",
      },
    ]);
    await flushMicrotasks();
    expect(ended).toHaveBeenCalledWith({ kind: "completed" });
    expect(bridge.reply).not.toHaveBeenCalled();

    // Second turn reuses the discovered dedicated Orca chat ID and does not resend the primer.
    const r2 = await session.deliver("[msg=m2 chat=c1 im=dingtalk]\n再查一下", "in-2");
    expect(r2.outcome).toBe("prompted");
    const secondSend = execCalls.filter((c) => c.args[0] === "orchestration" && c.args[1] === "send")[1];
    expect(secondSend?.args).toContain("--chat");
    expect(secondSend?.args).toContain("chat-uuid-77");
    expect(secondSend?.stdin).toBe("[msg=m2 chat=c1 im=dingtalk]\n再查一下");

    // Second turn: local bot forgot mingle CLI and replied directly -> conservative fallback posts via Mingle API.
    waits[1]?.resolve([
      {
        thread_id: "req-2",
        from_handle: "orca_session_id:chat-uuid-77",
        body: "查到了，服务正常",
      },
    ]);
    await flushMicrotasks();
    expect(bridge.hasReplied).toHaveBeenCalledWith(LOCAL_ENV.MINGLE_API, LOCAL_ENV.MINGLE_TOKEN, "c1", "m2");
    expect(bridge.reply).toHaveBeenCalledWith(LOCAL_ENV.MINGLE_API, LOCAL_ENV.MINGLE_TOKEN, "m2", "查到了，服务正常");

    await session.dispose();
    expect(execCalls.some((c) => c.args[0] === "terminal" && c.args[1] === "close")).toBe(true);
  });

  it("bridges remote paired computer bot replies through Mingle local API without leaking MINGLE_TOKEN", async () => {
    const { cli, execCalls, waits } = createFakeOrcaCli({ installed: true, running: true });
    const bridge = createFakeBridgeApi();
    const harness = orcaHarness({ cli, bridgeApi: bridge.api });

    const ended = vi.fn();
    const session = await harness.open(
      {
        harness: "orca",
        model: "client:inst_abc123/bot:bot-client-1",
        cwd: "/tmp/agent-home",
        appendSystemPrompt: "## Role\nProduct partner\n# Mingle CLI\nsecret manual",
        env: LOCAL_ENV,
      },
      { onTurnStarted: vi.fn(), onTurnEnded: ended, onActivity: vi.fn() },
    );

    const res = await session.deliver("[msg=m9 chat=c9 im=dingtalk]\n需求排期怎么定", "in-9");
    expect(res.outcome).toBe("prompted");

    const sendCall = execCalls.find((c) => c.args[0] === "orchestration" && c.args[1] === "send");
    expect(sendCall?.args).toContain("--on-client");
    expect(sendCall?.args).toContain("inst_abc123");
    expect(sendCall?.args).toContain("--to");
    expect(sendCall?.args).toContain("bot:bot-client-1");
    expect(sendCall?.stdin).not.toContain("secret-mingle-token-xyz");
    expect(sendCall?.stdin).not.toContain("127.0.0.1");

    waits[0]?.resolve([
      {
        thread_id: "req-1",
        from_handle: "remote:inst_abc123:bot-client-1",
        body: "下周三前定稿，我已经同步给研发",
      },
    ]);
    await flushMicrotasks();

    expect(bridge.reply).toHaveBeenCalledWith(
      LOCAL_ENV.MINGLE_API,
      LOCAL_ENV.MINGLE_TOKEN,
      "m9",
      "下周三前定稿，我已经同步给研发",
    );
    expect(ended).toHaveBeenCalledWith({ kind: "completed" });
    await session.dispose();
  });

  it("handles queued follow-ups while busy and recovers when a saved chat is closed", async () => {
    let closedOnce = false;
    const { cli, execCalls, waits } = createFakeOrcaCli({
      installed: true,
      running: true,
      onSend: (args, _stdin, count) => {
        if (count === 3 && !closedOnce && args.includes("chat-old")) {
          closedOnce = true;
          return {
            ok: false,
            error: { code: "chat_closed", message: "Closed chat, so pick one that `orca bot chats`" },
          };
        }
        return { ok: true, result: { messageId: `req-${count}` } };
      },
    });
    const bridge = createFakeBridgeApi();
    const harness = orcaHarness({ cli, bridgeApi: bridge.api });
    const started = vi.fn();
    const ended = vi.fn();

    const session = await harness.open(
      {
        harness: "orca",
        model: "bot:bot-local-1",
        cwd: "/tmp/agent-home",
        appendSystemPrompt: "## Role\nHelper",
        env: LOCAL_ENV,
      },
      { onTurnStarted: started, onTurnEnded: ended, onActivity: vi.fn() },
    );

    const first = await session.deliver("[msg=m1 chat=c1 im=dingtalk]\n第一条", "i1");
    expect(first.outcome).toBe("prompted");

    // Second message arrives while first turn is running -> queued.
    const second = await session.deliver("[msg=m2 chat=c1 im=dingtalk]\n第二条", "i2");
    expect(second.outcome).toBe("queued");

    // First reply settles with chat-old; second turn automatically starts and settles.
    waits[0]?.resolve([
      { thread_id: "req-1", from_handle: "orca_session_id:chat-old", body: "DONE" },
      { thread_id: "req-2", from_handle: "orca_session_id:chat-old", body: "第二条结果" },
    ]);
    await flushMicrotasks();

    expect(started).toHaveBeenCalledTimes(2);
    expect(ended).toHaveBeenCalledTimes(2);
    expect(bridge.reply).toHaveBeenCalledWith(LOCAL_ENV.MINGLE_API, LOCAL_ENV.MINGLE_TOKEN, "m2", "第二条结果");

    // Now test stale chat recovery on a 3rd turn.
    const third = await session.deliver("[msg=m3 chat=c1 im=dingtalk]\n第三条", "i3");
    expect(third.outcome).toBe("prompted");
    const sends = execCalls.filter((c) => c.args[0] === "orchestration" && c.args[1] === "send");
    expect(sends.at(-1)?.args).toContain("new");

    await session.abort();
    expect(ended).toHaveBeenLastCalledWith({ kind: "aborted" });
    await session.dispose();
  });
});

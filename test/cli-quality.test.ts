import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkMingleOutboundQuality, evaluateOutbound, RELEASE_WINDOW_MS } from "../src/cli/quality.ts";
import { type Rig, rig, runCliNode, until } from "./helpers.ts";

let current: Rig | undefined;
const scratchDirs: string[] = [];

function makeStateDir(outbound: "enforce" | "observe" | "off" = "enforce"): string {
  const dir = mkdtempSync(join(tmpdir(), "mingle-quality-test-"));
  scratchDirs.push(dir);
  writeFileSync(join(dir, "mode.json"), JSON.stringify({ outbound, inbound: "enforce" }), "utf8");
  return dir;
}

afterEach(async () => {
  await current?.close();
  current = undefined;
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const AI_WALL = [
  "## 问题复盘总结",
  "**根因分析**：底层重构了多租户结构化表单逻辑",
  "**修复方案**：更新了 src/demo/app.ts 和 dist/bundle.js",
  "**验证结果**：全链路自测通过，总而言之显著提升闭环体验！✅👍",
].join("\n");

const WARN_ONLY = "## 简短标题\n已经修好了，刷新页面就能看到。";
const CLEAN_SHORT = "已修好，刷新页面再点导出就能正常下载。";

describe("CLI outbound quality gate (unit)", () => {
  it("blocks 1st and 2nd block_candidate on group, auto-releases 3rd, and resets after 5-min window", () => {
    const stateDir = makeStateDir("enforce");
    const t0 = 1_700_000_000_000;

    const first = checkMingleOutboundQuality({
      text: AI_WALL,
      target: "cGroup1",
      targetName: "产品反馈群",
      isDm: false,
      stateDir,
      nowMs: t0,
    });
    expect(first.allowed).toBe(false);
    expect(first.outcome).toBe("blocked");
    expect(first.result?.grade).toBe("block_candidate");
    expect(first.result?.score).toBeGreaterThanOrEqual(60);
    expect(first.blockMessage).toContain("第 1/2 次拦截");
    expect(first.blockMessage).toContain("--force-long");

    const second = checkMingleOutboundQuality({
      text: AI_WALL,
      target: "cGroup1",
      targetName: "产品反馈群",
      isDm: false,
      stateDir,
      nowMs: t0 + 10_000,
    });
    expect(second.allowed).toBe(false);
    expect(second.outcome).toBe("blocked");
    expect(second.blockMessage).toContain("第 2/2 次拦截");

    const third = checkMingleOutboundQuality({
      text: AI_WALL,
      target: "cGroup1",
      targetName: "产品反馈群",
      isDm: false,
      stateDir,
      nowMs: t0 + 20_000,
    });
    expect(third.allowed).toBe(true);
    expect(third.outcome).toBe("released");

    // After release cleared strikes, a later block_candidate starts fresh at 1/2.
    const fourth = checkMingleOutboundQuality({
      text: AI_WALL,
      target: "cGroup1",
      targetName: "产品反馈群",
      isDm: false,
      stateDir,
      nowMs: t0 + 30_000,
    });
    expect(fourth.allowed).toBe(false);
    expect(fourth.blockMessage).toContain("第 1/2 次拦截");

    // After 5 minutes, prior strike expires so the next one is still 1/2 (not 2/2).
    const afterWindow = checkMingleOutboundQuality({
      text: AI_WALL,
      target: "cGroup1",
      targetName: "产品反馈群",
      isDm: false,
      stateDir,
      nowMs: t0 + 30_000 + RELEASE_WINDOW_MS + 1_000,
    });
    expect(afterWindow.allowed).toBe(false);
    expect(afterWindow.blockMessage).toContain("第 1/2 次拦截");
  });

  it("allows warn and clean messages without blocking", () => {
    const stateDir = makeStateDir("enforce");
    const clean = checkMingleOutboundQuality({ text: CLEAN_SHORT, target: "cGroup2", isDm: false, stateDir });
    expect(clean.allowed).toBe(true);
    expect(clean.result?.grade).toBe("ok");

    const warn = checkMingleOutboundQuality({ text: WARN_ONLY, target: "cGroup2", isDm: false, stateDir });
    expect(warn.allowed).toBe(true);
    expect(warn.result?.grade).toBe("warn");
  });

  it("exempts DM/owner chats, --force-long, MINGLE_QUALITY_GUARD=off, and mode.json outbound=observe", () => {
    const enforceDir = makeStateDir("enforce");

    const dm = checkMingleOutboundQuality({ text: AI_WALL, target: "cDm1", isDm: true, stateDir: enforceDir });
    expect(dm.allowed).toBe(true);
    expect(dm.outcome).toBe("dm_exempt");

    const forced = checkMingleOutboundQuality({
      text: AI_WALL,
      target: "cGroup3",
      isDm: false,
      forceLong: true,
      stateDir: enforceDir,
    });
    expect(forced.allowed).toBe(true);
    expect(forced.outcome).toBe("force_long");

    const envOff = checkMingleOutboundQuality({
      text: AI_WALL,
      target: "cGroup3",
      isDm: false,
      stateDir: enforceDir,
      env: { MINGLE_QUALITY_GUARD: "off" },
    });
    expect(envOff.allowed).toBe(true);
    expect(envOff.outcome).toBe("off");

    const observeDir = makeStateDir("observe");
    const observed = checkMingleOutboundQuality({
      text: AI_WALL,
      target: "cGroup3",
      isDm: false,
      stateDir: observeDir,
    });
    expect(observed.allowed).toBe(true);
    expect(observed.outcome).toBe("observed");
    const logLines = readFileSync(join(observeDir, "outbound-observe.jsonl"), "utf8").trim().split("\n");
    expect(logLines.length).toBe(1);
    expect(JSON.parse(logLines[0] as string)).toMatchObject({
      channel: "mingle-cli",
      mode: "observe",
      outcome: "observed",
      grade: "block_candidate",
    });
  });

  it("does not penalize dev jargon or code fences in dev groups", () => {
    const text = "修好了 src/demo/app.ts 和 dist/bundle.js：\n```ts\nconst ok = true;\n```";
    const externalRes = evaluateOutbound(text, { audience: "external" });
    const devRes = evaluateOutbound(text, { audience: "dev" });
    expect(externalRes.grade).toBe("block_candidate");
    expect(devRes.grade).toBe("ok");
  });

  it("allows a clear ~290-char 4-paragraph troubleshooting reply (one-screen calibrated threshold)", () => {
    const goodTroubleshooting = [
      "@陈亮 查完这两个工单的日志和配置，原因已经定位清楚了，两块分别处理：",
      "1. 工单 WO202612310018 导出空白，是因为导出字段里勾选了已停用的自定义项「结算方式」，后台过滤掉了整行，我已在测试环境兼容兜底，旧工单重新点导出就能正常出表。",
      "2. 工单 WO202612310025 审批人没收到提醒，是审批节点配了离职员工，系统跳过后没有顺延到部门主管，麻烦运营同学在审批流里改一下兜底人。",
      "这两处我先在预发环境验过，没问题的话今天下午随例行窗口一起上生产，上线后我在这里再同步大家。",
    ].join("\n\n");
    const stateDir = makeStateDir("enforce");
    const res = checkMingleOutboundQuality({
      text: goodTroubleshooting,
      target: "cGroupCalibrated",
      targetName: "客户支持群",
      isDm: false,
      stateDir,
    });
    expect(res.allowed).toBe(true);
    expect(res.result?.metrics.proseChars).toBeGreaterThan(220);
    expect(res.result?.metrics.proseChars).toBeLessThan(380);
    expect(res.result?.score).toBeLessThan(60);
    expect(res.result?.grade).toBe("ok");
  });
});

describe("CLI outbound quality gate (end-to-end mingle message send/reply)", () => {
  async function captureEnv(): Promise<{
    r: Rig;
    env: Record<string, string>;
    groupChat: string;
    groupMsg: string;
    dmChat: string;
  }> {
    let env: Record<string, string> | undefined;
    current = await rig(async (t) => {
      env ??= t.options.env as Record<string, string>;
    });
    // Receive a group message and a DM message so both chat kinds exist.
    current.channel.receive({
      text: "@Alex 请帮忙看下导出问题",
      chat: { platformId: "grp-feedback", kind: "group", name: "客户反馈群" },
      sender: { id: "u1", name: "王敏", isBot: false },
    });
    await until(() => {
      if (!env) return false;
      const g = current!.mingle.store.agentChats(current!.agentId).find((c) => c.kind === "group");
      return Boolean(g && current!.mingle.store.chatMessages(g.id, 5).length > 0);
    });
    current.channel.receive({
      text: "私聊同步一下",
      chat: { platformId: "dm-owner", kind: "dm" },
      sender: { id: "owner1", name: "小黄", isBot: false },
    });
    await until(() =>
      current!.mingle.store.agentChats(current!.agentId).some((c) => c.kind === "dm" && c.platform === "telegram"),
    );
    const chats = current.mingle.store.agentChats(current.agentId);
    const group = chats.find((c) => c.kind === "group")!;
    const dm = chats.find((c) => c.kind === "dm" && c.platform === "telegram")!;
    const groupMsgs = current.mingle.store.chatMessages(group.id, 5);
    return {
      r: current,
      env: env as Record<string, string>,
      groupChat: group.id,
      groupMsg: groupMsgs[0]!.id,
      dmChat: dm.id,
    };
  }

  it("blocks 1st/2nd AI-wall reply on group, lets shortened reply keep quote card, and auto-releases 3rd", async () => {
    const { r, env, groupMsg } = await captureEnv();
    const stateDir = makeStateDir("enforce");
    const cliEnv: Record<string, string> = { ...env, MSG_HEURISTICS_STATE: stateDir };
    delete cliEnv.MINGLE_QUALITY_GUARD;
    delete cliEnv.MSG_HEURISTICS_OUTBOUND_MODE;

    const r1 = await runCliNode(cliEnv, ["message", "reply", groupMsg], AI_WALL);
    expect(r1.code).toBe(1);
    expect(r1.stderr).toContain("mingle-quality-guard");
    expect(r1.stderr).toContain("第 1/2 次拦截");
    expect(r.channel.sent.length).toBe(0);

    // Agent shortens and retries with the same message id -> succeeds with quote card intact.
    const okShort = await runCliNode(cliEnv, ["message", "reply", groupMsg], CLEAN_SHORT);
    expect(okShort.code).toBe(0);
    expect(r.channel.sent.length).toBe(1);
    expect(r.channel.sent[0]?.text).toBe(CLEAN_SHORT);
    expect(r.channel.sent[0]?.replyTo).toBeTruthy();

    // 2nd AI-wall on same group is blocked (2/2), then 3rd auto-releases.
    const r2 = await runCliNode(cliEnv, ["message", "reply", groupMsg], AI_WALL);
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain("第 2/2 次拦截");
    expect(r.channel.sent.length).toBe(1);

    const r3 = await runCliNode(cliEnv, ["message", "reply", groupMsg], AI_WALL);
    expect(r3.code).toBe(0);
    expect(r.channel.sent.length).toBe(2);
    expect(r.channel.sent[1]?.replyTo).toBeTruthy();
  });

  it("exempts --force-long, DM chats, MINGLE_QUALITY_GUARD=off, and mode.json outbound=observe", async () => {
    const { r, env, groupChat, dmChat } = await captureEnv();
    const enforceDir = makeStateDir("enforce");
    const cliEnv: Record<string, string> = { ...env, MSG_HEURISTICS_STATE: enforceDir };
    delete cliEnv.MINGLE_QUALITY_GUARD;
    delete cliEnv.MSG_HEURISTICS_OUTBOUND_MODE;

    // 1. DM chat is never blocked.
    const dmRes = await runCliNode(cliEnv, ["message", "send", "--to", dmChat], AI_WALL);
    expect(dmRes.code).toBe(0);
    expect(r.channel.sent.length).toBe(1);

    // 2. --force-long bypasses on group chat.
    const forcedRes = await runCliNode(cliEnv, ["message", "send", "--to", groupChat, "--force-long"], AI_WALL);
    expect(forcedRes.code).toBe(0);
    expect(r.channel.sent.length).toBe(2);

    // 3. MINGLE_QUALITY_GUARD=off bypasses on group chat.
    const offRes = await runCliNode(
      { ...cliEnv, MINGLE_QUALITY_GUARD: "off" },
      ["message", "send", "--to", groupChat],
      AI_WALL,
    );
    expect(offRes.code).toBe(0);
    expect(r.channel.sent.length).toBe(3);

    // 4. mode.json outbound=observe never blocks on group chat.
    const observeDir = makeStateDir("observe");
    const obsRes = await runCliNode(
      { ...cliEnv, MSG_HEURISTICS_STATE: observeDir },
      ["message", "send", "--to", groupChat],
      AI_WALL,
    );
    expect(obsRes.code).toBe(0);
    expect(r.channel.sent.length).toBe(4);
  });
});

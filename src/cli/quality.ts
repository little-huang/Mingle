import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Call } from "./common.ts";

/**
 * Deterministic outbound AI-tone & writing-quality gate for `mingle message send` / `reply`.
 *
 * Mirrors `~/.codex/automations/_shared/msg_heuristics/outbound_quality.py` in pure TypeScript
 * (0 subprocess overhead) and reads `~/.codex/state/msg-heuristics/mode.json` so
 * `--set-mode outbound=observe|enforce|off` applies uniformly across both `dws` and Mingle.
 *
 * Only gates `block_candidate` (score >= 60) on non-DM group chats when mode is `"enforce"`.
 * Includes a per-target 2-strike / 5-min auto-release valve so an agent can never deadlock.
 */

export type OutboundMode = "enforce" | "observe" | "off";
export type Audience = "dev" | "external";
export type Grade = "ok" | "warn" | "block_candidate";

export interface QualityFlag {
  readonly code: string;
  readonly weight: number;
  readonly detail: string;
}

export interface QualityResult {
  readonly score: number;
  readonly grade: Grade;
  readonly flags: readonly QualityFlag[];
  readonly metrics: {
    readonly proseChars: number;
    readonly lines: number;
    readonly emojis: number;
    readonly boldColons: number;
  };
}

export interface QualityCheckInput {
  readonly text: string;
  readonly target: string;
  readonly targetName?: string;
  readonly isDm?: boolean;
  readonly forceLong?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly blockDir?: string;
  readonly nowMs?: number;
}

export interface QualityVerdict {
  readonly allowed: boolean;
  readonly outcome: "off" | "force_long" | "observed" | "allowed" | "dm_exempt" | "released" | "blocked";
  readonly mode: OutboundMode;
  readonly result?: QualityResult;
  readonly blockMessage?: string;
}

export const RELEASE_WINDOW_MS = 300_000;
export const MAX_BLOCKS_BEFORE_RELEASE = 2;

const IMG_RE = /!\[[^\]]*\]\([^)]+\)/g;
const LINK_MD_RE = /\[([^\]]+)\]\(https?:\/\/[^)]+\)/g;
const URL_RE = /https?:\/\/\S+/g;
const MENTION_RE = /<@[^>]+>|@[\w\u4e00-\u9fff·_-]{1,20}/g;

const MD_HEADING_RE = /^\s*#{1,6}\s+\S/m;
const MD_QUOTE_RE = /^\s*>\s+\S/m;
const MD_TABLE_RE = /^\s*\|.+\|\s*$/m;
const CODE_FENCE_RE = /```/;
const BOLD_COLON_RE = /\*\*[^*\n]{2,28}\*\*\s*[：:]/g;
const NUMBERED_LINE_RE = /^\s*\d+[.、)]\s+/gm;
const EMOJI_RE = /(?:✅|👍|🎉|👌|🙏|🚀|💪|✨|🔥|❤️|❤|🫡|🤝|😊|💡|⚡|📌|🎯)/gu;
const DEV_JARGON_RE =
  /底层重构|结构化表单|多租户|租户隔离|四端同步|PC\s*Claw|\bworktree\b|\bcommit\s+[0-9a-f]{7,}\b|\bdist\/|\bSwarm\b|全链路自测|\bTab\b|\b(?:feature|pre_master|hotfix)\/[\w.-]+|\b[\w-]+\.(?:vue|tsx?|jsx?|java|py)\b|src\/[\w/-]+/gi;
const AI_CLICHE_RE =
  /总而言之|综上所述|值得注意的是|需要注意的是|非常好的建议|宝贵反馈|非常理解你的感受|你提出了一个非常关键|帮我们提前抓到一个关键问题|赋能|抓手|颗粒度|全方位|显著提升|闭环体验|高度契合|核心价值在于/g;
const EMPATHY_PIVOT_RE = /(?:你说得对|确实太慢了|确实多余|很实用|非常实用|提得很好).{0,24}(?:[：:—]|1\.)/;
const FLATTERY_RE =
  /谢谢.{0,12}(?:反馈|提的|指出|提醒|配合)|感谢.{0,10}(?:反馈|支持|配合)|这个(?:建议|点)很|辛苦.{0,6}(?:验收|核对|帮忙)/;

const DEV_AUDIENCE_HINTS = ["前端", "后端", "研发", "开发", "shb #base", "codeup", "运维"];

const FLAG_TIPS: Readonly<Record<string, string>> = {
  MD_BANNED_SYNTAX: "去掉 # 标题 / 引用块 / 表格 / 代码块",
  WALL_OF_TEXT: "压短到 350–450 字 / ≤7 行（超 500 字的长明细放文档发链接）",
  LONG_MESSAGE: "尽量精简到 350–450 字 / ≤7 行（手机一屏可读）",
  BOLD_COLON_SPAM: "去掉连续 **加粗项**： 报告腔列表，直接说结论和用户变化",
  BOLD_COLON_LIST: "减少 **加粗项**： 列表腔",
  DEV_JARGON_LEAK: "把研发黑话换成「用户在页面看到什么、少做什么」",
  OVER_ENUMERATED: "精简编号条目，挑最有感的 1–2 点说",
  MULTI_EMOJI: "单条最多保留 1 个 emoji（短回复可不加）",
  REPEAT_EMOJI: "换个 emoji 或去掉，别和上一条重复盖章",
  AI_CLICHE: "去掉 AI 书面套话，改用自然口语",
  AI_EMPATHY_PIVOT: "少铺垫夸奖转折，直接给结论和改法",
  REPEAT_FLATTERY: "同群刚夸/谢过，直接说结论和变化即可",
};

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MSG_HEURISTICS_STATE || join(homedir(), ".codex", "state", "msg-heuristics");
}

export function outboundMode(options: { env?: NodeJS.ProcessEnv; modePath?: string } = {}): OutboundMode {
  const env = options.env ?? process.env;
  const envV = (env.MINGLE_QUALITY_GUARD || env.MSG_HEURISTICS_OUTBOUND_MODE || "").trim().toLowerCase();
  if (envV === "off" || envV === "observe" || envV === "enforce") return envV;
  const modePath = options.modePath ?? join(defaultStateDir(env), "mode.json");
  try {
    const data = JSON.parse(readFileSync(modePath, "utf8")) as { outbound?: unknown };
    const v = String(data?.outbound ?? "")
      .trim()
      .toLowerCase();
    if (v === "off" || v === "observe" || v === "enforce") return v;
  } catch {
    // Missing or unreadable mode.json defaults to enforce.
  }
  return "enforce";
}

function stripNonProse(text: string): string {
  return (text || "").replace(IMG_RE, "").replace(LINK_MD_RE, "$1").replace(URL_RE, "").replace(MENTION_RE, "").trim();
}

function trailingEmoji(text: string): string {
  const found = (text || "").trim().match(EMOJI_RE);
  return found && found.length > 0 ? (found[found.length - 1] ?? "") : "";
}

export function inferAudience(targetName = "", targetId = ""): Audience {
  const hay = `${targetName} ${targetId}`.toLowerCase();
  return DEV_AUDIENCE_HINTS.some((k) => hay.includes(k)) ? "dev" : "external";
}

export function evaluateOutbound(
  text: string,
  options: { recentOutbound?: readonly string[]; audience?: Audience } = {},
): QualityResult {
  const raw = (text || "").trim();
  if (!raw) {
    return { score: 0, grade: "ok", flags: [], metrics: { proseChars: 0, lines: 0, emojis: 0, boldColons: 0 } };
  }
  const audience = options.audience ?? "external";
  const prose = stripNonProse(raw);
  const nonEmptyLines = prose.split(/\r?\n/).filter((ln) => ln.trim().length > 0);
  const proseChars = [...prose.replace(/\s+/g, "")].length;
  const lineCount = nonEmptyLines.length;
  const emojis = raw.match(EMOJI_RE) ?? [];
  const boldColons = raw.match(BOLD_COLON_RE) ?? [];
  const numbered = prose.match(NUMBERED_LINE_RE) ?? [];

  const flags: QualityFlag[] = [];
  let score = 0;
  const add = (code: string, weight: number, detail: string) => {
    flags.push({ code, weight, detail });
    score += weight;
  };

  const mdHits: string[] = [];
  if (MD_HEADING_RE.test(raw)) mdHits.push("heading");
  if (MD_QUOTE_RE.test(raw)) mdHits.push("blockquote");
  if (MD_TABLE_RE.test(raw)) mdHits.push("table");
  if (CODE_FENCE_RE.test(raw) && audience !== "dev") mdHits.push("code_fence");
  if (mdHits.length > 0) add("MD_BANNED_SYNTAX", 35, mdHits.join(","));

  if (proseChars > 520 || lineCount > 10) {
    add("WALL_OF_TEXT", 35, `${proseChars}c/${lineCount}L`);
  } else if (proseChars > 380 || lineCount > 7) {
    add("LONG_MESSAGE", 25, `${proseChars}c/${lineCount}L`);
  }

  if (boldColons.length >= 3) {
    add("BOLD_COLON_SPAM", 30, `x${boldColons.length}`);
  } else if (boldColons.length === 2 && proseChars > 180) {
    add("BOLD_COLON_LIST", 15, `x${boldColons.length}`);
  }

  if (audience !== "dev") {
    const jargon = [...new Set(prose.match(DEV_JARGON_RE) ?? [])].sort();
    if (jargon.length > 0) add("DEV_JARGON_LEAK", 30, jargon.slice(0, 4).join(","));
  }

  if (numbered.length >= 4) add("OVER_ENUMERATED", 20, `${numbered.length} items`);

  if (emojis.length >= 2) add("MULTI_EMOJI", 20, emojis.slice(0, 4).join(""));

  const prevList = (options.recentOutbound ?? []).filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  const curTail = trailingEmoji(raw);
  if (curTail && prevList.length > 0 && trailingEmoji(prevList[prevList.length - 1] ?? "") === curTail) {
    add("REPEAT_EMOJI", 20, `same=${curTail}`);
  }

  const cliches = prose.match(AI_CLICHE_RE) ?? [];
  if (cliches.length > 0) {
    add("AI_CLICHE", 25, [...new Set(cliches)].join(",").slice(0, 60));
  } else if (EMPATHY_PIVOT_RE.test(prose) && (boldColons.length >= 1 || numbered.length >= 2)) {
    add("AI_EMPATHY_PIVOT", 18, "validate+enumerate");
  }

  if (
    FLATTERY_RE.test(prose.slice(0, 100)) &&
    prevList.slice(-2).some((p) => FLATTERY_RE.test(stripNonProse(p).slice(0, 100)))
  ) {
    add("REPEAT_FLATTERY", 22, "consecutive_thanks");
  }

  score = Math.min(100, score);
  const grade: Grade = score >= 60 ? "block_candidate" : score >= 30 ? "warn" : "ok";
  return {
    score,
    grade,
    flags,
    metrics: { proseChars, lines: lineCount, emojis: emojis.length, boldColons: boldColons.length },
  };
}

function loadJsonObject(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function saveJsonAtomic(path: string, data: unknown): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), "utf8");
    renameSync(tmp, path);
  } catch {
    // Fail-open on state write errors.
  }
}

function blockFileForTarget(blockDir: string, key: string): string {
  const safe = Buffer.from(key, "utf8").toString("base64url").slice(0, 64) || "default";
  return join(blockDir, `${safe}.json`);
}

function formatLocalTs(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function checkMingleOutboundQuality(input: QualityCheckInput): QualityVerdict {
  const env = input.env ?? process.env;
  const stateDir = input.stateDir ?? defaultStateDir(env);
  const mode = outboundMode({ env, modePath: join(stateDir, "mode.json") });
  if (input.forceLong) {
    return { allowed: true, outcome: "force_long", mode };
  }
  if (mode === "off") {
    return { allowed: true, outcome: "off", mode };
  }

  const nowMs = input.nowMs ?? Date.now();
  const key = (input.target || "mingle-cli").slice(0, 80);
  const isolatedTestWithoutState = Boolean(env.VITEST && !env.MSG_HEURISTICS_STATE && !input.stateDir);
  const recentPath = join(stateDir, "recent-out.json");
  const logPath = join(stateDir, "outbound-observe.jsonl");
  const blockDir =
    input.blockDir ??
    (input.stateDir || env.MSG_HEURISTICS_STATE
      ? join(stateDir, "mingle-blocks")
      : join(tmpdir(), "mingle-quality-blocks"));

  const recentMap = isolatedTestWithoutState ? {} : loadJsonObject(recentPath);
  const prevRaw = recentMap[key];
  const prev = Array.isArray(prevRaw) ? prevRaw.filter((v): v is string => typeof v === "string") : [];
  const audience = inferAudience(input.targetName ?? "", input.target);
  const result = evaluateOutbound(input.text, { recentOutbound: prev, audience });

  let outcome: QualityVerdict["outcome"] = mode === "observe" ? "observed" : "allowed";
  let blockMessage: string | undefined;

  if (mode === "enforce" && result.grade === "block_candidate") {
    if (input.isDm) {
      outcome = "dm_exempt";
    } else {
      const bf = blockFileForTarget(blockDir, key);
      const rawState = loadJsonObject(bf);
      const rawStamps = Array.isArray(rawState.stamps) ? rawState.stamps : [];
      const stamps = rawStamps.filter(
        (t): t is number =>
          typeof t === "number" && Number.isFinite(t) && nowMs - t >= 0 && nowMs - t <= RELEASE_WINDOW_MS,
      );
      if (stamps.length >= MAX_BLOCKS_BEFORE_RELEASE) {
        outcome = "released";
        saveJsonAtomic(bf, { stamps: [] });
      } else {
        outcome = "blocked";
        stamps.push(nowMs);
        saveJsonAtomic(bf, { stamps });
        const tips = result.flags.map((f) => `${f.code}(${f.detail}): ${FLAG_TIPS[f.code] ?? ""}`).join("；");
        blockMessage =
          `mingle-quality-guard: 已拦截（score=${result.score}/100，第 ${stamps.length}/${MAX_BLOCKS_BEFORE_RELEASE} 次拦截，消息未发出，原引用卡片不受影响）。\n` +
          `外发正文 AI 味/写法超标：${tips}\n` +
          `请精简为一屏可读的自然口语（约 350–450 字 / ≤7 行，直接给结论和用户可见变化，去掉 **标题**： 堆砌、# 标题/引用块/表格与研发黑话；超 500 字的长明细先落文档再发链接），然后保留原命令重发。\n` +
          `若确需原样发长文：第 3 次将自动放行，或显式加 --force-long / MINGLE_QUALITY_GUARD=off。`;
      }
    }
  }

  if (!isolatedTestWithoutState) {
    if (outcome !== "blocked") {
      recentMap[key] = [...prev, (input.text || "").slice(0, 600)].slice(-2);
      const keys = Object.keys(recentMap);
      if (keys.length > 200) {
        for (const oldK of keys.slice(0, keys.length - 200)) delete recentMap[oldK];
      }
      saveJsonAtomic(recentPath, recentMap);
    }
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      const rec = {
        ts: formatLocalTs(nowMs),
        mode,
        outcome,
        channel: "mingle-cli",
        target: key,
        audience,
        score: result.score,
        grade: result.grade,
        flags: result.flags.map((f) => f.code),
        metrics: result.metrics,
        preview: (input.text || "").trim().replace(/\s+/g, " ").slice(0, 140),
      };
      appendFileSync(logPath, `${JSON.stringify(rec)}\n`, "utf8");
    } catch {
      // Fail-open on logging errors.
    }
  }

  return {
    allowed: outcome !== "blocked",
    outcome,
    mode,
    result,
    ...(blockMessage ? { blockMessage } : {}),
  };
}

interface ChatSummary {
  id: string;
  platform: string;
  kind: string;
  name: string | null;
  lastAt: number | null;
}

export async function resolveTargetForQuality(
  call: Call,
  kind: "send" | "reply",
  opts: { to?: string | undefined; messageId?: string | undefined },
): Promise<{ target: string; targetName: string; isDm: boolean }> {
  const fromChat = (chat: { id: string; platform: string; kind: string; name: string | null }) => ({
    target: chat.id,
    targetName: chat.name ?? "",
    isDm: chat.kind === "dm" || chat.platform === "local",
  });
  try {
    if (kind === "reply" && opts.messageId) {
      // Fast 1-call lookup (available once Mingle server restarts with this patch).
      try {
        const info = await call<{
          id: string;
          chatId: string;
          chat: { id: string; platform: string; kind: string; name: string | null };
        }>("GET", `/v1/agent/messages/${encodeURIComponent(opts.messageId)}`);
        if (info?.chat) return fromChat(info.chat);
      } catch {
        // Older running server process before restart: fall back to existing endpoints.
      }
      type WhoamiBrief = { line?: string; doing?: { id: string; from: string | null; chat?: string | null }[] };
      const [chats, whoami] = await Promise.all([
        call<ChatSummary[]>("GET", "/v1/agent/chats").catch(() => [] as ChatSummary[]),
        call<WhoamiBrief>("GET", "/v1/agent/whoami").catch((): WhoamiBrief => ({ doing: [] })),
      ]);
      const byTask = (whoami.doing ?? []).find(
        (t) => t.from === opts.messageId || (Boolean(whoami.line) && t.id === whoami.line),
      );
      if (byTask?.chat) {
        const chat = chats.find((c) => c.id === byTask.chat);
        if (chat) return fromChat(chat);
      }
      const recent = [...chats].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, 8);
      for (const chat of recent) {
        try {
          await call<unknown[]>(
            "GET",
            `/v1/agent/chats/${encodeURIComponent(chat.id)}/messages?around=${encodeURIComponent(opts.messageId)}&limit=1`,
          );
          return fromChat(chat);
        } catch {
          // Not in this chat; check next recent chat.
        }
      }
      return { target: "", targetName: "", isDm: true };
    }

    const chats = await call<ChatSummary[]>("GET", "/v1/agent/chats");
    if (opts.to) {
      const chat = chats.find((c) => c.id === opts.to);
      if (chat) return fromChat(chat);
      // Sending --to a contact or person ID always opens/targets a direct chat (DM).
      return { target: opts.to, targetName: "", isDm: true };
    }
    const whoami = await call<{ line?: string; doing?: { id: string; chat?: string | null }[] }>(
      "GET",
      "/v1/agent/whoami",
    );
    const task = whoami.line ? (whoami.doing ?? []).find((t) => t.id === whoami.line) : undefined;
    if (task?.chat) {
      const chat = chats.find((c) => c.id === task.chat);
      if (chat) return fromChat(chat);
    }
    return { target: "", targetName: "", isDm: true };
  } catch {
    // Fail-open so real server/auth errors surface cleanly.
    return { target: "", targetName: "", isDm: true };
  }
}

import type {
  ChannelConnection,
  ChatRef,
  LiveReply,
  Mention,
  Platform,
  ReactionState,
  SendResult,
} from "../channels/channel.ts";
import type { Failure } from "../harness/harness.ts";
import { MAX_BOT_HOPS } from "./trigger.ts";

/**
 * What a person sees between sending a message and getting the answer:
 * a reaction on their message, and where the platform allows it a reply
 * that shows the agent's progress and then becomes the answer.
 */

const CHINESE: readonly Platform[] = ["wechat", "wecom", "feishu", "dingtalk", "dingtalk-personal", "qq"];
const RENDER_EVERY_MS = 1000;
const TICK_MS = 5000;
const MAX_STEPS = 4;
/** A step still running after this long says how long it has taken. */
const SLOW_STEP_MS = 120_000;
/** Characters of a task's title in its card's header. */
const TITLE_CHARS = 24;
/** Below this many seconds the progress line shows no elapsed time. */
const SHOW_TIME_AFTER_S = 3;

type Lang = "zh" | "en";

const TEXT = {
  zh: {
    thinking: "正在思考",
    working: "正在处理",
    stepsDone: (n: number) => `已完成 ${n} 步`,
    progress: "进展：",
    slowStep: (m: number) => `（当前步骤已耗时 ${m} 分钟…）`,
    waitingReply: "等待你回复",
    needsFromYou: "需要确认：",
    stalled: "没做完就停下了，回复这条消息我会接着做。",
    seconds: (n: number) => `${n} 秒`,
    minutes: (m: number, s: number) => `${m} 分 ${s} 秒`,
    answeredBelow: "已回复，见下方消息。",
    continuing: "还在处理，完成后另发一条消息回复。",
    unanswered: "暂未回复。",
    stopped: "已叫停。",
    paused: "已暂停，这条消息不会再回复。",
    pausedNote: (name: string) => `${name} 已暂停，暂时不回复消息。`,
    askNote: "我先问一下我的主人，同意后我会回复你。",
    someone: "有人",
    askOwnerDm: (who: string, name: string, preview: string) =>
      `${who} 想和 ${name} 私聊：「${preview}」\n在电脑上打开 Mingle，在「需要你处理」里允许或拒绝。`,
    askOwnerGroup: (group: string, who: string, name: string, preview: string) =>
      `${name} 被拉进了群「${group}」，${who} 在群里 @ 了它：「${preview}」\n在电脑上打开 Mingle，在「需要你处理」里允许或拒绝这个群。`,
    claimed: (name: string) => `好了，你现在是 ${name} 的主人。直接在这里给我发消息，或者把我拉进群里 @ 我。`,
    botBrake: (bot: string, n: number) => `我和 ${bot} 已经来回 ${n} 轮了，先停下。需要我继续的话，请 @ 我。`,
    failed: "处理时出错了，请稍后再发一次。",
    nothingToStop: "现在没有在处理的事。",
    failures: {
      auth: (h: string) => `${h} 没有登录，暂时回复不了。请在运行 Mingle 的电脑上登录 ${h}，然后再发一次。`,
      quota: (h: string, until?: string) =>
        `${h} 的用量额度用完了，暂时回复不了${until ? `，预计 ${until} 恢复` : ""}。`,
      billing: (h: string) => `${h} 的账户需要充值或付费，暂时回复不了。`,
      model: () => "当前选的模型用不了。请在 Mingle 里换一个模型，然后再发一次。",
      busy: (h: string) => `${h} 那边暂时繁忙，请过一会儿再发一次。`,
      tooLarge: () => "这次的内容太长，处理不了。请精简后再发。",
      notInstalled: (h: string) => `这台电脑上找不到 ${h}，暂时回复不了。`,
    },
    waiting: {
      quota: (h: string, until?: string) =>
        `${h} 的用量额度用完了${until ? `，预计 ${until} 恢复` : ""}。这条消息会先等着，恢复后自动回复，不用再发。`,
      busy: (h: string, minutes: number) => `${h} 那边暂时繁忙，${minutes} 分钟后自动重试，不用再发。`,
    },
    steps: {
      command: "运行命令",
      read: "查看文件",
      edit: "修改文件",
      search: "搜索",
      web: "查资料",
      delegate: "分派子任务",
      plan: "整理计划",
      other: "使用工具",
    },
  },
  en: {
    thinking: "Thinking",
    working: "Working",
    stepsDone: (n: number) => `${n} ${n === 1 ? "step" : "steps"}`,
    progress: "Progress: ",
    slowStep: (m: number) => ` (${m}m on this step…)`,
    waitingReply: "Waiting for your reply",
    needsFromYou: "Needs from you: ",
    stalled: "Stopped before finishing. Reply here and I'll pick it up.",
    seconds: (n: number) => `${n}s`,
    minutes: (m: number, s: number) => `${m}m ${s}s`,
    answeredBelow: "Answered below.",
    continuing: "Still working on it. The answer will come as a new message.",
    unanswered: "No reply yet.",
    stopped: "Stopped.",
    paused: "Paused. This message won't get a reply.",
    pausedNote: (name: string) => `${name} is paused and not replying for now.`,
    askNote: "Let me check with my owner first. I'll reply once they say yes.",
    someone: "Someone",
    askOwnerDm: (who: string, name: string, preview: string) =>
      `${who} wants to talk to ${name}: "${preview}"\nOpen Mingle on your computer to allow or decline them under Needs you.`,
    askOwnerGroup: (group: string, who: string, name: string, preview: string) =>
      `${name} was added to the group "${group}", where ${who} mentioned it: "${preview}"\nOpen Mingle on your computer to allow or decline the group under Needs you.`,
    claimed: (name: string) => `Done: you're ${name}'s owner now. Message me here, or add me to a group and @ me.`,
    botBrake: (bot: string, n: number) =>
      `${bot} and I have gone back and forth ${n} ${n === 1 ? "time" : "times"}, so I'm stopping here. @ me if you want me to go on.`,
    failed: "Something went wrong. Send it again in a moment.",
    nothingToStop: "Nothing to stop.",
    failures: {
      auth: (h: string) =>
        `${h} is not signed in, so I can't reply. Sign in to ${h} on the computer running Mingle, then send this again.`,
      quota: (h: string, until?: string) =>
        `${h} has used up its usage limit${until ? ` until ${until}` : ""}, so I can't reply right now.`,
      billing: (h: string) => `${h} needs a payment or more credits before I can reply.`,
      model: () => "The selected model can't be used. Pick another model in Mingle, then send this again.",
      busy: (h: string) => `${h} is busy right now. Send this again in a little while.`,
      tooLarge: () => "This is too long to handle. Shorten it and send again.",
      notInstalled: (h: string) => `${h} is not installed on this computer, so I can't reply.`,
    },
    waiting: {
      quota: (h: string, until?: string) =>
        `${h} has used up its usage limit${until ? ` until ${until}` : ""}. This message will wait and get a reply once it resets; no need to send it again.`,
      busy: (h: string, minutes: number) =>
        `${h} is busy right now. I'll try again in ${minutes} min; no need to send it again.`,
    },
    steps: {
      command: "Running a command",
      read: "Reading files",
      edit: "Editing files",
      search: "Searching",
      web: "Looking things up",
      delegate: "Handing off a subtask",
      plan: "Planning",
      other: "Using a tool",
    },
  },
} as const;

type StepKind = keyof (typeof TEXT)["en"]["steps"];

/** Why a reply failed, as settle() receives it. */
export interface FailureNote {
  readonly failure: Failure;
  /** Display name of the agent's harness ("Claude Code"). */
  readonly harness: string;
  readonly resetsAt?: number;
  /** For a message left waiting: when Mingle tries it again. */
  readonly retryAt?: number;
}

export function langFor(platform: Platform): Lang {
  return CHINESE.includes(platform) ? "zh" : "en";
}

/** "Stopped." / "Nothing to stop." in the chat's language. */
export function stopNote(platform: Platform, stopped: boolean): string {
  const t = TEXT[langFor(platform)];
  return stopped ? t.stopped : t.nothingToStop;
}

/**
 * What Mingle says about people the owner has not let in yet (docs/spec.md 4.7), in the chat's
 * language: to them once, to the owner once, and to whoever claims the bot with its code.
 */
export function accessText(platform: Platform): {
  readonly askNote: string;
  askOwner(input: { agent: string; sender: string | null; group: string | null; body: string }): string;
  claimed(agent: string): string;
} {
  const t = TEXT[langFor(platform)];
  return {
    askNote: t.askNote,
    askOwner: ({ agent, sender, group, body }) => {
      const who = sender || t.someone;
      const flat = body.replace(/\s+/g, " ").trim();
      const preview = flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
      return group === null ? t.askOwnerDm(who, agent, preview) : t.askOwnerGroup(group, who, agent, preview);
    },
    claimed: t.claimed,
  };
}

/** What Mingle tells a chat that writes to a paused agent, in the chat's language. */
export function pausedNote(platform: Platform, name: string): string {
  return TEXT[langFor(platform)].pausedNote(name);
}

/**
 * What Mingle says, once, when bots have had their turns in a chat (docs/spec.md 4.2). Names the
 * other bot in plain text, never as a mention, so it does not wake it.
 */
export function botBrakeNote(platform: Platform, bot: string, limit = MAX_BOT_HOPS): string {
  const name = bot.replace(/^@+/, "").trim();
  const t = TEXT[langFor(platform)];
  return t.botBrake(name || (langFor(platform) === "zh" ? "另一个机器人" : "Another bot"), limit);
}

/** What to tell the person when the agent could not answer: what happened, and what helps. */
export function failureText(lang: Lang, why: FailureNote | undefined, now = Date.now()): string {
  const t = TEXT[lang];
  if (!why) return t.failed;
  const h = why.harness;
  const f = t.failures;
  switch (why.failure) {
    case "auth":
      return f.auth(h);
    case "quota":
      return f.quota(h, why.resetsAt && why.resetsAt > now ? resetTime(lang, why.resetsAt, now) : undefined);
    case "billing":
      return f.billing(h);
    case "model_unavailable":
      return f.model();
    case "rate_limited":
    case "overloaded":
    case "provider":
      return f.busy(h);
    case "input_too_large":
      return f.tooLarge();
    case "not_installed":
      return f.notInstalled(h);
    default:
      return t.failed;
  }
}

/** What to tell the person whose message waits for a passing failure: what happened, and that it will be answered. */
export function waitingText(lang: Lang, why: FailureNote, now = Date.now()): string {
  const w = TEXT[lang].waiting;
  if (why.failure === "quota") {
    return w.quota(why.harness, why.resetsAt && why.resetsAt > now ? resetTime(lang, why.resetsAt, now) : undefined);
  }
  return w.busy(why.harness, Math.max(1, Math.round(((why.retryAt ?? now) - now) / 60_000)));
}

function resetTime(lang: Lang, at: number, now: number): string {
  const locale = lang === "zh" ? "zh-CN" : "en";
  const time = new Date(at);
  const sameDay = new Date(now).toDateString() === time.toDateString();
  return new Intl.DateTimeFormat(locale, {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(time);
}

/**
 * Live replies remembered by their platform id after they close, so a reply to one that was settled
 * with a short note (never stored as a message) still finds what it answered.
 */
const CARDS_KEPT = 500;

function cardKey(agentId: string, chatPlatformId: string, platformId: string): string {
  return `${agentId}\u0000${chatPlatformId}\u0000${platformId}`;
}

/** A note sent as its own message at most this often per chat, so a burst of failures is one note. */
const NOTE_EVERY_MS = 60_000;

function flatTitle(title: string): string {
  const one = title.replace(/[*`_]/g, "").replace(/\s+/g, " ").trim();
  const chars = [...one];
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS - 1).join("")}…` : one;
}

/** A harness tool name in plain words. Names differ per harness (Bash, shell, exec_command…). */
export function stepKind(tool: string): StepKind {
  const name = tool.toLowerCase();
  if (/todo|plan/.test(name)) return "plan";
  if (/web|fetch|browse|http|url/.test(name)) return "web";
  if (/bash|shell|exec|command|terminal|run/.test(name)) return "command";
  if (/grep|glob|search|find/.test(name)) return "search";
  if (/edit|write|patch|create|replace|multiedit/.test(name)) return "edit";
  if (/read|view|cat|list|ls/.test(name)) return "read";
  if (/task|agent|delegate|spawn/.test(name)) return "delegate";
  return "other";
}

/**
 * What a tool call works on, read out of its input with secrets already taken out (the caller knows
 * the session's variables; `toolSubject`'s `clean`). Nothing here is shown as it is: `stepTarget`
 * cuts it down to what the chat may see.
 */
export interface ToolSubject {
  readonly path?: string;
  readonly url?: string;
  readonly command?: string;
  readonly pattern?: string;
}

const PATH_KEYS = ["file_path", "path", "notebook_path", "filePath", "filename", "file"];
const COMMAND_KEYS = ["command", "cmd"];
const PATTERN_KEYS = ["pattern", "query", "glob", "regex"];
/** Characters a step's target keeps in the card. */
const TARGET_CHARS = 40;

/**
 * The parts of a tool call's input a progress card can name. `clean` runs on the raw input and on
 * each value read out of its JSON (where quotes and line breaks are escaped), so a secret is taken
 * out in either form.
 */
export function toolSubject(input: string | undefined, clean: (text: string) => string = (t) => t): ToolSubject {
  const raw = clean(input?.trim() ?? "");
  if (!raw) return {};
  const text = (value: unknown): string | undefined => {
    if (typeof value === "string" && value.trim()) return clean(value.trim());
    if (Array.isArray(value) && value.every((v) => typeof v === "string") && value.length)
      return clean(value.join(" "));
    return undefined;
  };
  if (raw.startsWith("{")) {
    try {
      const value = JSON.parse(raw) as Record<string, unknown>;
      const pick = (keys: readonly string[]) => keys.map((k) => text(value[k])).find(Boolean);
      const path = pick(PATH_KEYS);
      const url = text(value.url);
      const command = pick(COMMAND_KEYS);
      const pattern = pick(PATTERN_KEYS);
      // A patch names its files inside: `*** Update File: src/a.ts`.
      const patched =
        path ??
        text(value.input)
          ?.match(/\*\*\* (?:Update|Add|Delete) File: ([^\n]+)/)?.[1]
          ?.trim() ??
        undefined;
      return {
        ...(patched ? { path: patched } : {}),
        ...(url ? { url } : {}),
        ...(command ? { command } : {}),
        ...(pattern ? { pattern } : {}),
      };
    } catch {
      // Not JSON after all: the text as it came.
    }
  }
  const patched = raw.match(/\*\*\* (?:Update|Add|Delete) File: ([^\n]+)/)?.[1]?.trim();
  if (patched) return { path: patched };
  if (/^https?:\/\//i.test(raw)) return { url: raw };
  return { command: raw };
}

/** The last part of a path, Unix or Windows: never the folders above it. */
export function baseName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) ?? "";
}

function hostName(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** One line, no backticks (the target sits in a code span), at most `TARGET_CHARS`. */
function flat(text: string): string {
  const one = text.replace(/`/g, "'").replace(/\s+/g, " ").trim();
  const chars = [...one];
  return chars.length > TARGET_CHARS ? `${chars.slice(0, TARGET_CHARS - 1).join("")}…` : one;
}

const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "dash", "fish", "pwsh", "powershell", "cmd", "cmd.exe"]);
const PREFIXES = new Set(["sudo", "env", "time", "nohup", "exec", "command", "nice"]);
const SETUP = /^(cd|pushd|popd|export|set|source|\.|unset|true|:)$/;

/**
 * A command line's working part: out of a shell wrapper (`bash -lc '…'`), past `cd …&&` and the
 * like, without leading `FOO=bar` assignments or redirections. Returned as words.
 */
function commandWords(command: string): string[] {
  let text = command.trim();
  for (let i = 0; i < 3; i++) {
    // Quoted (`bash -lc 'git status'`), or unquoted as an argument list joins it (`["bash", "-lc", "git status"]`).
    const wrapped =
      text.match(/^(?:\S*[\\/])?(\S+)\s+(?:-\w+\s+)*-\w*c\s+(['"])([\s\S]*)\2\s*$/) ??
      text.match(/^(?:\S*[\\/])?(\S+)\s+(?:-\w+\s+)*-\w*c\s+()([\s\S]+)$/);
    if (!wrapped || !SHELL_WRAPPERS.has((wrapped[1] ?? "").toLowerCase())) break;
    text = wrapped[3] ?? "";
  }
  const segments = text.split(/&&|\|\||;|\n|\|/);
  for (const segment of segments) {
    const words = segment
      .replace(/\d*[<>]+&?\s*\S*/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] as string)) words.shift();
    while (words.length && PREFIXES.has(words[0] as string)) words.shift();
    if (!words.length || SETUP.test(words[0] as string)) continue;
    return words;
  }
  return [];
}

/** A path-like word as its last part, so a command never shows the folders on this computer. */
function shortWord(word: string): string {
  const bare = word.replace(/^['"]|['"]$/g, "");
  if (/[\\/]/.test(bare) && !/^https?:\/\//i.test(bare)) return baseName(bare) || bare;
  if (/^https?:\/\//i.test(bare)) return hostName(bare) || bare;
  return bare;
}

/**
 * What a step works on, as far as this chat may see it (docs/spec.md 4.3 "实时回复"): a file's name,
 * a site's host, and only in the owner's own direct chat the command or search itself; elsewhere a
 * command is just its program. Undefined when there is nothing safe to show.
 */
export function stepTarget(kind: StepKind, subject: ToolSubject | undefined, ownerDm: boolean): string | undefined {
  if (!subject) return undefined;
  const out = (text: string | undefined) => {
    const done = text ? flat(text) : "";
    return done || undefined;
  };
  switch (kind) {
    case "read":
    case "edit":
      return out(subject.path ? baseName(subject.path) : undefined);
    case "web":
      return out(subject.url ? hostName(subject.url) : undefined);
    case "search":
      if (ownerDm && subject.pattern) return out(subject.pattern);
      return out(subject.path ? baseName(subject.path) : undefined);
    case "command": {
      const words = subject.command ? commandWords(subject.command) : [];
      if (!words.length) return undefined;
      const program = baseName(words[0] as string);
      if (!ownerDm) return /^[A-Za-z0-9._+-]+$/.test(program) ? out(program) : undefined;
      return out([program, ...words.slice(1).map(shortWord)].join(" "));
    }
    default:
      return undefined;
  }
}

interface Step {
  kind: StepKind;
  target?: string;
  count: number;
}

interface Entry {
  readonly agentId: string;
  readonly chatId?: string | undefined;
  /** Matches activity() calls: the agentId for the main session, or a line-specific key. */
  readonly scope: string;
  readonly chat: ChatRef;
  readonly platformMessageId: string;
  readonly connection: ChannelConnection;
  readonly lang: Lang;
  readonly startedAt: number;
  /** Shown in the owner's own direct chat: commands and searches may be named there. */
  readonly ownerDm: boolean;
  /** A background task's own card: its title leads the header. */
  readonly title?: string;
  live: Promise<LiveReply | undefined>;
  working: boolean;
  steps: Step[];
  /** Tool calls finished, and started (one more while a step runs). */
  done: number;
  started: number;
  /** When the latest step began; a step still running after `SLOW_STEP_MS` says so. */
  lastStepAt: number;
  /** What the line said about how far it is (`task status`). */
  progress?: string | undefined;
  /** What the line waits for (`task wait`): the clock stops and the card asks for the answer. */
  waitingFor?: string | undefined;
  lastRender: number;
  pending: NodeJS.Timeout | undefined;
  tick: NodeJS.Timeout | undefined;
  /**
   * The one adapter call in flight (opening the live reply plus a progress write, or the handover
   * finish). While it runs, later renders are dropped; answer/settle drain it before finishing.
   */
  inFlight: Promise<void> | undefined;
  closed: boolean;
}

export class LiveReplies {
  private readonly entries = new Map<string, Entry>();
  /**
   * Live replies by agent, chat and platform id (Telegram ids are only unique within a chat) → the
   * message each answers, newest last.
   */
  private readonly cards = new Map<string, string>();
  private readonly notedAt = new Map<string, number>();
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly canEmit: (agentId: string, chatId: string) => boolean | Promise<boolean>;

  constructor(
    log: (line: string) => void = () => {},
    now: () => number = Date.now,
    canEmit: (agentId: string, chatId: string) => boolean | Promise<boolean> = () => true,
  ) {
    this.log = log;
    this.now = now;
    this.canEmit = canEmit;
  }

  /** A message the agent will handle arrived: react, and open a live reply where possible. */
  open(input: {
    messageId: string;
    agentId: string;
    chatId?: string;
    scope?: string;
    platform: Platform;
    chat: ChatRef;
    platformMessageId: string;
    groupProgress?: boolean;
    senderId: string;
    connection: ChannelConnection;
    /** The message came from the agent's owner in a direct chat. */
    ownerDm?: boolean;
    /** A background task's own card (docs/spec.md 4.13): its title in the header. */
    title?: string;
    /** What the line already said about how far it is, before its card opened. */
    progress?: string | null;
  }): void {
    const { connection, chat } = input;
    const lang = langFor(input.platform);
    const entry: Entry = {
      agentId: input.agentId,
      chatId: input.chatId,
      scope: input.scope ?? input.agentId,
      chat,
      platformMessageId: input.platformMessageId,
      connection,
      lang,
      startedAt: this.now(),
      ownerDm: input.ownerDm ?? false,
      ...(input.title ? { title: input.title } : {}),
      ...(input.progress ? { progress: input.progress } : {}),
      live: Promise.resolve(undefined),
      working: false,
      steps: [],
      done: 0,
      started: 0,
      lastStepAt: 0,
      lastRender: 0,
      pending: undefined,
      tick: undefined,
      inFlight: undefined,
      closed: false,
    };
    const begin = () => {
      if (entry.closed) return Promise.resolve(undefined);
      void connection.react(chat, input.platformMessageId, "processing").catch(() => {});
      // Keep reactions and failure delivery, but never create a message we would need to withdraw.
      if (!connection.startLive || (chat.kind !== "dm" && input.groupProgress === false)) {
        return Promise.resolve(undefined);
      }
      const started = connection
        .startLive(chat, {
          replyTo: input.platformMessageId,
          ...(chat.kind !== "dm" && input.senderId ? { mention: input.senderId } : {}),
          initial: this.render(entry),
        })
        .catch((error) => {
          this.log(`live reply could not start: ${(error as Error).message}`);
          return undefined;
        })
        .then((live) => {
          // No live reply here (none could start, or the chat takes none): nothing to keep moving.
          if (!live) clearInterval(entry.tick);
          else if (live.platformId) this.keepCard(input.agentId, chat.platformId, live.platformId, input.messageId);
          return live;
        });
      // Keep the elapsed time moving only when a live card actually opened.
      void started.then((live) => {
        if (!live || entry.closed) return;
        this.startTick(entry);
      });
      return started;
    };
    const gate = input.chatId ? this.canEmit(input.agentId, input.chatId) : true;
    if (gate === false) {
      this.entries.set(input.messageId, entry);
      return;
    }
    if (gate === true) {
      entry.live = begin();
    } else {
      entry.live = gate.catch(() => false).then((allowed) => (allowed && !entry.closed ? begin() : undefined));
    }
    this.entries.set(input.messageId, entry);
  }

  /** Keep the elapsed time moving even while nothing else happens. */
  private startTick(entry: Entry): void {
    clearInterval(entry.tick);
    entry.tick = setInterval(() => this.schedule(entry), TICK_MS);
    entry.tick.unref?.();
  }

  /**
   * Progress from a harness session. Applies to every open reply in that session's scope. A tool
   * call starts a step; `subject` is what it works on, with secrets already taken out.
   */
  activity(scope: string, kind: "thinking" | "tool", tool?: string, subject?: ToolSubject): void {
    for (const entry of this.inScope(scope)) {
      if (kind === "tool") {
        entry.working = true;
        entry.started++;
        entry.lastStepAt = this.now();
        // Working again after `task wait`: the clock runs again.
        if (entry.waitingFor !== undefined) {
          entry.waitingFor = undefined;
          this.startTick(entry);
        }
        const step = stepKind(tool ?? "");
        this.addStep(entry, { kind: step, count: 1 }, stepTarget(step, subject, entry.ownerDm));
      }
      this.schedule(entry);
    }
  }

  /**
   * More about a step: its input arrived after it started (`input`), or it finished (`end`). Either
   * can name what the latest step of that kind works on, if it had no name yet.
   */
  step(scope: string, phase: "input" | "end", tool: string, subject?: ToolSubject): void {
    for (const entry of this.inScope(scope)) {
      if (phase === "end") entry.done = Math.min(entry.started, entry.done + 1);
      const kind = stepKind(tool);
      const last = entry.steps.at(-1);
      const target = stepTarget(kind, subject, entry.ownerDm);
      if (last && last.kind === kind && last.target === undefined && target && last.count === 1) {
        entry.steps.pop();
        this.addStep(entry, last, target);
      }
      this.schedule(entry);
    }
  }

  /** The line said how far it is (`task status`): shown under the header of its open cards. */
  progress(scope: string, text: string): void {
    const line = text.replace(/\s+/g, " ").trim();
    if (!line) return;
    for (const entry of this.inScope(scope)) {
      entry.progress = line;
      this.schedule(entry);
    }
  }

  /**
   * The line waits for an answer (`task wait`): its open cards stop the clock and say what it needs.
   * Settled later with `settle(id, "asked")`, which leaves the card as it is now.
   */
  wait(scope: string, waitingFor: string): void {
    const text = waitingFor.replace(/\s+/g, " ").trim();
    if (!text) return;
    for (const entry of this.inScope(scope)) {
      entry.waitingFor = text;
      clearInterval(entry.tick);
      this.schedule(entry);
    }
  }

  private inScope(scope: string): Entry[] {
    return [...this.entries.values()].filter((e) => e.scope === scope && !e.closed);
  }

  /** A step joins the one before only when it does the same thing to the same target. */
  private addStep(entry: Entry, step: Step, target: string | undefined): void {
    const last = entry.steps.at(-1);
    if (last && last.kind === step.kind && last.target === target) {
      last.count += step.count;
      return;
    }
    entry.steps.push({ ...step, ...(target ? { target } : {}) });
    // Only the latest few are shown; older ones are gone from the card anyway.
    if (entry.steps.length > MAX_STEPS * 4) entry.steps.splice(0, entry.steps.length - MAX_STEPS);
  }

  /**
   * The agent answered this message. If a live reply is open, the answer goes into it
   * and its result is returned; otherwise undefined, and the caller sends normally.
   */
  async answer(messageId: string, markdown: string, mentions?: readonly Mention[]): Promise<SendResult | undefined> {
    const entry = this.entries.get(messageId);
    if (!entry || entry.closed) return undefined;
    this.close(entry, messageId);
    void entry.connection.react(entry.chat, entry.platformMessageId, "done").catch(() => {});
    // A progress write may still be in flight (a render, or the handover's "still working" finish):
    // it lands first, then this reads whatever entry.live points at now.
    await entry.inFlight;
    const live = await entry.live;
    if (!live) return undefined;
    try {
      const result = await live.finish(markdown, mentions?.length ? mentions : undefined);
      return result.kind === "sent" ? result : undefined;
    } catch (error) {
      this.log(`live reply could not finish: ${(error as Error).message}`);
      return undefined;
    }
  }

  /**
   * The message is settled some other way. Closes its live reply with a short note.
   * A failure, or a wait for one to pass, is always told: where no live reply can carry it, as a
   * message of its own.
   */
  settle(
    messageId: string,
    outcome: "answered" | "unanswered" | "stopped" | "paused" | "failed" | "waiting" | "asked" | "stalled",
    why?: FailureNote,
  ): void {
    const entry = this.entries.get(messageId);
    if (!entry || entry.closed) return;
    this.close(entry, messageId);
    const reaction: ReactionState = outcome === "answered" ? "done" : outcome === "failed" ? "error" : "none";
    void entry.connection.react(entry.chat, entry.platformMessageId, reaction).catch(() => {});
    const t = TEXT[entry.lang];
    // A line that asked and waits (`task wait`) leaves the card as it froze: what it needs, no clock.
    const asked = outcome === "asked" && entry.waitingFor !== undefined;
    const note =
      outcome === "stalled" || (outcome === "asked" && !asked)
        ? t.stalled
        : outcome === "answered"
          ? t.answeredBelow
          : outcome === "unanswered"
            ? t.unanswered
            : outcome === "stopped"
              ? t.stopped
              : outcome === "paused"
                ? t.paused
                : outcome === "waiting" && why
                  ? waitingText(entry.lang, why, this.now())
                  : failureText(entry.lang, why, this.now());
    void Promise.resolve(entry.inFlight)
      .then(() => entry.live)
      .then(async (live) => {
        const body = asked ? this.render(entry) : `*${note}*`;
        const result = live ? await live.finish(body).catch(() => undefined) : undefined;
        // No live reply, or it could not be finished (QQ's stream window, a refused frame):
        // a failure still reaches the person, as its own message.
        // A message left waiting is told the same way: the person should not send it again.
        if (result?.kind !== "sent" && (outcome === "failed" || outcome === "waiting"))
          await this.sendNote(entry, note);
      })
      .catch((error) => this.log(`could not tell about a failed reply: ${(error as Error).message}`));
  }

  private async sendNote(entry: Entry, note: string): Promise<void> {
    if (entry.chatId) {
      const allowed = await Promise.resolve(this.canEmit(entry.agentId, entry.chatId)).catch(() => false);
      if (!allowed) return;
    }
    const key = `${entry.agentId}\u0000${entry.chat.platformId}`;
    const last = this.notedAt.get(key);
    if (last !== undefined && this.now() - last < NOTE_EVERY_MS) return;
    this.notedAt.set(key, this.now());
    const result = await entry.connection.send({ chat: entry.chat, text: note, replyTo: entry.platformMessageId });
    if (result.kind !== "sent") this.log(`failure note was not sent (${result.kind})`);
  }

  /**
   * The message a live reply answers, by the reply's platform id: someone replied to the progress
   * card rather than to anything Mingle stored. Kept after the reply closes, for the latest
   * `CARDS_KEPT` of them; gone after a restart, when the platform's own reply chain is all there is.
   */
  answering(agentId: string, chatPlatformId: string, platformId: string): string | undefined {
    return this.cards.get(cardKey(agentId, chatPlatformId, platformId));
  }

  private keepCard(agentId: string, chatPlatformId: string, platformId: string, messageId: string): void {
    const key = cardKey(agentId, chatPlatformId, platformId);
    this.cards.delete(key);
    this.cards.set(key, messageId);
    while (this.cards.size > CARDS_KEPT) {
      const oldest = this.cards.keys().next().value;
      if (oldest === undefined) break;
      this.cards.delete(oldest);
    }
  }

  /** Whether a live reply for this message is still open. */
  isOpen(messageId: string): boolean {
    const entry = this.entries.get(messageId);
    return Boolean(entry && !entry.closed);
  }

  /** Open replies of an agent, e.g. to settle them all when its turn fails. */
  openFor(agentId: string): string[] {
    return [...this.entries].filter(([, e]) => e.agentId === agentId && !e.closed).map(([id]) => id);
  }

  /** Open replies of one session scope (e.g. a single line), leaving other lines untouched. */
  openForScope(scope: string): string[] {
    return [...this.entries].filter(([, e]) => e.scope === scope && !e.closed).map(([id]) => id);
  }

  dispose(): void {
    for (const [id, entry] of this.entries) this.close(entry, id);
  }

  private close(entry: Entry, messageId: string): void {
    entry.closed = true;
    clearTimeout(entry.pending);
    clearInterval(entry.tick);
    this.entries.delete(messageId);
  }

  private schedule(entry: Entry): void {
    // A slow adapter can hold one write for seconds; while it runs, renders due in between are
    // dropped rather than queued, so a burst of progress cannot pile up behind the connection.
    // Activity still lands on the entry: the next render carries it.
    if (entry.closed || entry.pending || entry.inFlight) return;
    const wait = Math.max(0, entry.lastRender + RENDER_EVERY_MS - this.now());
    entry.pending = setTimeout(() => {
      entry.pending = undefined;
      if (entry.closed || entry.inFlight) return;
      entry.lastRender = this.now();
      const content = this.render(entry);
      entry.inFlight = entry.live
        .then((live) => {
          if (entry.closed) return;
          if (live?.until === undefined || this.now() < live.until) return live?.update(content);
          return this.handOver(entry, live);
        })
        .catch(() => {})
        .finally(() => {
          entry.inFlight = undefined;
        });
    }, wait);
  }

  /**
   * The platform is about to stop taking updates to the live reply: close it with a note while it
   * still can, and let the answer go out as a message of its own.
   */
  private async handOver(entry: Entry, live: LiveReply): Promise<void> {
    entry.live = Promise.resolve(undefined);
    clearInterval(entry.tick);
    await live.finish(`*${TEXT[entry.lang].continuing}*`);
  }

  /** The progress shown while the agent works, or, once its line waits for an answer, what it needs. */
  render(
    entry: Pick<Entry, "lang" | "startedAt" | "working" | "steps"> &
      Partial<Pick<Entry, "done" | "started" | "lastStepAt" | "progress" | "waitingFor" | "title">>,
  ): string {
    const t = TEXT[entry.lang];
    const done = entry.done ?? 0;
    const count = done > 0 ? ` · ${t.stepsDone(done)}` : "";
    const lines: string[] = [];
    if (entry.waitingFor !== undefined) {
      // The clock stops: nothing happens until someone answers.
      lines.push(`**${t.waitingReply}**${count}`, "", `${t.needsFromYou}${entry.waitingFor}`);
      return lines.join("\n");
    }
    const elapsed = Math.max(0, Math.round((this.now() - entry.startedAt) / 1000));
    const base = entry.working ? t.working : t.thinking;
    const title = entry.title ? flatTitle(entry.title) : "";
    const label = title ? `${base}${entry.lang === "zh" ? "：" : ": "}${title}` : base;
    // The first frame goes out at once; "· 0 s" there says nothing, and on a platform that
    // keeps showing it, it reads as stuck. The time appears once there is some to show.
    lines.push(
      elapsed < SHOW_TIME_AFTER_S
        ? `**${label}…**${count}`
        : `**${label}** · ${elapsed < 60 ? t.seconds(elapsed) : t.minutes(Math.floor(elapsed / 60), elapsed % 60)}${count}`,
    );
    if (entry.progress) lines.push("", `${t.progress}${entry.progress}`);
    const recent = entry.steps.slice(-MAX_STEPS);
    if (recent.length > 0) {
      lines.push("");
      // One step still running this long says so, so a slow command does not read as a stuck card.
      const running = (entry.started ?? 0) > done;
      const slowFor = running && entry.lastStepAt ? this.now() - entry.lastStepAt : 0;
      // A Markdown list: Feishu renders real bullets, Telegram shows "- ". The current step ends in "…".
      recent.forEach((step, i) => {
        const current = i === recent.length - 1;
        const what = `${t.steps[step.kind]}${step.target ? ` · \`${step.target}\`` : ""}${step.count > 1 ? ` ×${step.count}` : ""}`;
        const tail = !current ? "" : slowFor >= SLOW_STEP_MS ? t.slowStep(Math.floor(slowFor / 60_000)) : "…";
        lines.push(`- ${what}${tail}`);
      });
    }
    return lines.join("\n");
  }
}

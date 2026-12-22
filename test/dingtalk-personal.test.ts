import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChannelEvents,
  ChatRef,
  ConnectionState,
  InboundMessage,
  OnboardingEvent,
} from "../src/channels/channel.ts";
import {
  type DingtalkPersonalConnection,
  DWS_STREAM_EVENTS,
  dingtalkPersonalChannel,
  evaluateDwsStreamStatus,
} from "../src/channels/dingtalk-personal/dingtalk-personal.ts";
import {
  buildDwsExecEnv,
  createDwsRunner,
  DwsCliError,
  type DwsExecOptions,
  type DwsRunner,
  type DwsStreamHandle,
  findDwsBinary,
  needsWindowsCmdShell,
  parseDwsErrorPayload,
} from "../src/channels/dingtalk-personal/dws-cli.ts";
import {
  decodeAttachmentHandle,
  EventDeduper,
  encodeAttachmentHandle,
  parseDwsEventLine,
  parsePolledMessage,
} from "../src/channels/dingtalk-personal/parser.ts";
import { MingleError } from "../src/core/errors.ts";

// ------------------------------------------------------------------ test doubles

class FakeStreamHandle extends EventEmitter implements DwsStreamHandle {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;
  stopped = false;
  stopCalls = 0;
  readonly args: readonly string[];

  constructor(args: readonly string[]) {
    super();
    this.args = args;
  }

  emitStderr(text: string): void {
    this.stderr.write(text);
  }

  emitStdout(text: string): void {
    this.stdout.write(text);
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopCalls += 1;
    this.emit("exit", 0, "SIGTERM");
  }
}

interface ExecCall {
  readonly args: readonly string[];
  readonly options: DwsExecOptions | undefined;
}

class FakeDwsRunner implements DwsRunner {
  binary: string | undefined = "/usr/local/bin/dws";
  readonly execCalls: ExecCall[] = [];
  readonly streams: FakeStreamHandle[] = [];
  installCalls = 0;
  childPids: readonly number[] = [];
  execHandler: (args: readonly string[], options?: DwsExecOptions) => Promise<unknown> | unknown = async () => ({});
  onSpawn?: (stream: FakeStreamHandle) => void;

  async findBinary(): Promise<string | undefined> {
    return this.binary;
  }

  async installDws(): Promise<void> {
    this.installCalls += 1;
    this.binary = "/opt/homebrew/bin/dws";
  }

  async listChildPids(): Promise<readonly number[]> {
    return this.childPids;
  }

  async execJson<T = unknown>(args: readonly string[], options?: DwsExecOptions): Promise<T> {
    this.execCalls.push({ args: [...args], options });
    return (await this.execHandler(args, options)) as T;
  }

  spawnStream(args: readonly string[]): DwsStreamHandle {
    const stream = new FakeStreamHandle(args);
    this.streams.push(stream);
    this.onSpawn?.(stream);
    return stream;
  }
}

function streamAt(runner: FakeDwsRunner, index: number): FakeStreamHandle {
  const s = runner.streams[index];
  if (!s) throw new Error(`expected stream at index ${index}`);
  return s;
}

function makeEvents() {
  const messages: InboundMessage[] = [];
  const states: ConnectionState[] = [];
  const events: ChannelEvents = {
    onMessage: (m) => messages.push(m),
    onState: (s) => states.push(s),
    onMembership: () => {},
  };
  return { events, messages, states };
}

const DEFAULT_CREDS = {
  userId: "staff_self",
  openDingTalkId: "odt_self",
  userName: "Alice",
  corpId: "dingcorp1",
  corpName: "Acme",
};

const GROUP_CHAT: ChatRef = { platformId: "cidGroup123", kind: "group", name: "Engineering" };
const DM_USER_CHAT: ChatRef = { platformId: "odt_bob", kind: "dm", name: "Bob" };

afterEach(() => {
  vi.useRealTimers();
});

// ------------------------------------------------------------------ dws-cli.ts

describe("dws-cli helpers", () => {
  it("resolves dws binary across DWS_BIN, standard paths, Windows LOCALAPPDATA, and PATH", async () => {
    const fromEnv = await findDwsBinary({
      env: { DWS_BIN: "/custom/dws" },
      home: "/Users/test",
      platform: "darwin",
      exists: async (p) => p === "/custom/dws",
    });
    expect(fromEnv).toBe("/custom/dws");

    const fromLocalBin = await findDwsBinary({
      env: {},
      home: "/Users/test",
      platform: "darwin",
      exists: async (p) => p === "/Users/test/.local/bin/dws",
    });
    expect(fromLocalBin).toBe("/Users/test/.local/bin/dws");

    const fromHomebrew = await findDwsBinary({
      env: {},
      home: "/Users/test",
      platform: "darwin",
      exists: async (p) => p === "/opt/homebrew/bin/dws",
    });
    expect(fromHomebrew).toBe("/opt/homebrew/bin/dws");

    const fromWin = await findDwsBinary({
      env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
      home: "C:\\Users\\test",
      platform: "win32",
      exists: async (p) => p.endsWith("dws.exe") && p.includes("AppData"),
    });
    expect(fromWin).toContain("dws.exe");

    const fromPath = await findDwsBinary({
      env: { PATH: "/opt/custom/bin:/usr/bin" },
      home: "/Users/test",
      platform: "linux",
      exists: async (p) => p === "/opt/custom/bin/dws",
    });
    expect(fromPath).toBe("/opt/custom/bin/dws");
  });

  it("parses structured JSON and diagnostic stderr error payloads", () => {
    const jsonErr = parseDwsErrorPayload(
      JSON.stringify({
        error: {
          code: 429,
          category: "rate_limit",
          reason: "cooldown",
          message: "subscription in cooldown",
          retryable: true,
          retry_after_seconds: 12,
        },
      }),
    );
    expect(jsonErr.retryable).toBe(true);
    expect(jsonErr.retryAfterSeconds).toBe(12);
    expect(jsonErr.reason).toBe("cooldown");

    const terminalErr = parseDwsErrorPayload("subscribe failed: terminal_hold retryable=false");
    expect(terminalErr.retryable).toBe(false);
    expect(terminalErr.reason).toBe("terminal_hold");
  });

  it("stops a real child stream gracefully with SIGTERM (never SIGKILL)", async () => {
    const runner = createDwsRunner({ binary: process.execPath, stopTimeoutMs: 2_000 });
    const handle = runner.spawnStream([
      "-e",
      `process.on("SIGTERM", () => { process.stdout.write("got-sigterm\\n"); process.exit(0); });
       process.stderr.write("ready\\n");
       setInterval(() => {}, 1000);`,
    ]);

    let stdout = "";
    let stderrReady = false;
    await new Promise<void>((resolve) => {
      handle.stderr.on("data", (chunk) => {
        if (String(chunk).includes("ready") && !stderrReady) {
          stderrReady = true;
          resolve();
        }
      });
      handle.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
    });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      handle.once("exit", (code, signal) => resolve({ code, signal }));
    });

    await handle.stop();
    const exited = await exitPromise;
    expect(stdout).toContain("got-sigterm");
    expect(exited.code).toBe(0);
    expect(exited.signal).toBeNull();
  });
});

// ------------------------------------------------------------------ parser.ts

describe("parser pure functions", () => {
  it("parses flattened group_all, o2o_all, at, self-filter, quote-to-self, and @name match", () => {
    const selfIds = ["odt_self", "staff_self"];
    const selfNames = ["Alice"];

    // Self message is filtered out.
    expect(
      parseDwsEventLine(
        JSON.stringify({
          type: "user_im_message_receive_group_all",
          message_id: "m_self",
          conversation_id: "cid1",
          sender: "Alice",
          sender_open_dingtalk_id: "odt_self",
          content: "my own message",
          event_time: 1700000000000,
        }),
        selfIds,
        selfNames,
      ),
    ).toBeUndefined();

    // Plain group message -> not addressed, not mentioned.
    const groupPlain = parseDwsEventLine(
      JSON.stringify({
        type: "user_im_message_receive_group_all",
        message_id: "m1",
        conversation_id: "cid1",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "hello team",
        event_time: 1700000001000,
      }),
      selfIds,
      selfNames,
    );
    expect(groupPlain).toMatchObject({
      platformId: "m1",
      chat: { platformId: "cid1", kind: "group" },
      sender: { id: "odt_bob", name: "Bob", isBot: false },
      text: "hello team",
      addressedToBot: false,
      mentioned: false,
      sentAt: 1700000001000,
    });

    // `at` event -> addressedToBot + mentioned.
    const groupAt = parseDwsEventLine(
      JSON.stringify({
        type: "user_im_message_receive_at",
        message_id: "m2",
        conversation_id: "cid1",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "@Alice check this PR",
        timestamp: "2026-08-31T10:00:00Z",
      }),
      selfIds,
      selfNames,
    );
    expect(groupAt).toMatchObject({
      platformId: "m2",
      text: "check this PR",
      addressedToBot: true,
      mentioned: true,
    });

    // Quoted reply to self (no @) -> addressedToBot: true, mentioned: false.
    const quoted = parseDwsEventLine(
      JSON.stringify({
        type: "user_im_message_receive_group_all",
        message_id: "m3",
        conversation_id: "cid1",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "sounds good",
        quoted_message: {
          message_id: "m_orig",
          sender: "Alice",
          sender_open_dingtalk_id: "odt_self",
          content: "should we ship?",
        },
      }),
      selfIds,
      selfNames,
    );
    expect(quoted).toMatchObject({
      platformId: "m3",
      replyTo: "m_orig",
      addressedToBot: true,
      mentioned: false,
    });

    // `@name` inside `group_all` -> addressedToBot + mentioned.
    const byName = parseDwsEventLine(
      JSON.stringify({
        type: "user_im_message_receive_group_all",
        message_id: "m4",
        conversation_id: "cid1",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "hey @Alice please review",
      }),
      selfIds,
      selfNames,
    );
    expect(byName).toMatchObject({
      platformId: "m4",
      text: "hey please review",
      addressedToBot: true,
      mentioned: true,
    });

    // DM (`o2o_all`) -> addressedToBot: true, kind: "dm".
    const dm = parseDwsEventLine(
      JSON.stringify({
        type: "user_im_message_receive_o2o_all",
        message_id: "m5",
        conversation_id: "cidDm1",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "hi privately",
      }),
      selfIds,
      selfNames,
    );
    expect(dm).toMatchObject({
      platformId: "m5",
      chat: { platformId: "cidDm1", kind: "dm" },
      addressedToBot: true,
      mentioned: false,
    });

    // Malformed lines return undefined without throwing.
    expect(parseDwsEventLine("{bad json", selfIds, selfNames)).toBeUndefined();
    expect(parseDwsEventLine("", selfIds, selfNames)).toBeUndefined();
  });

  it("parses polled +chat-messages items with bot detection, quotes, and resourceRefs", () => {
    const parsed = parsePolledMessage(
      {
        messageId: "pm1",
        conversationId: "cidGroup123",
        text: "@Alice see attached",
        sender: "DeployBot",
        senderId: "bot_1",
        createTime: "2026-08-31T12:00:00Z",
        quotedMessage: { messageId: "prev1", senderId: "odt_self" },
        resourceRefs: [{ mediaId: "media_99", fileName: "spec.pdf", size: 2048, mimeType: "application/pdf" }],
      },
      GROUP_CHAT,
      ["odt_self"],
      ["Alice"],
      ["bot_1"],
    );
    expect(parsed).toBeDefined();
    expect(parsed?.sender).toEqual({ id: "bot_1", name: "DeployBot", isBot: true });
    expect(parsed?.addressedToBot).toBe(true);
    expect(parsed?.mentioned).toBe(true);
    expect(parsed?.text).toBe("see attached");
    expect(parsed?.replyTo).toBe("prev1");
    expect(parsed?.attachments).toHaveLength(1);
    const handle = decodeAttachmentHandle(parsed?.attachments[0]?.id ?? "");
    expect(handle).toEqual({
      type: "mediaId",
      resourceId: "media_99",
      messageId: "pm1",
      conversationId: "cidGroup123",
    });
  });

  it("EventDeduper upgrades group_all -> at, drops at -> group_all, and stays bounded", () => {
    const deduper = new EventDeduper(3);

    expect(deduper.check("m1", { addressedToBot: false, mentioned: false })).toBe("accept");
    expect(deduper.check("m1", { addressedToBot: false, mentioned: false })).toBe("duplicate");
    expect(deduper.check("m1", { addressedToBot: true, mentioned: true })).toBe("upgrade");
    expect(deduper.check("m1", { addressedToBot: false, mentioned: false })).toBe("duplicate");

    expect(deduper.check("m2", { addressedToBot: true, mentioned: true })).toBe("accept");
    expect(deduper.check("m2", { addressedToBot: false, mentioned: false })).toBe("duplicate");

    deduper.check("m3", { addressedToBot: false, mentioned: false });
    deduper.check("m4", { addressedToBot: false, mentioned: false });
    expect(deduper.size).toBe(3);
  });
});

// ------------------------------------------------------------ setup & onboard

describe("setup and onboard", () => {
  it("reports dws_installed and dws_logged_in states and runs login action", async () => {
    const runner = new FakeDwsRunner();
    const channel = dingtalkPersonalChannel({ runner });
    expect(channel.platform).toBe("dingtalk-personal");
    expect(channel.trust).toBe("org");
    expect(channel.groupMessages).toBe(true);
    expect(channel.onboarding).toEqual({ kind: "credentials", fields: [] });

    // Missing binary.
    runner.binary = undefined;
    expect(await channel.setup?.check()).toEqual({
      checks: [
        { id: "dws_installed", state: "missing" },
        { id: "dws_logged_in", state: "unknown" },
      ],
    });

    // Installed, not logged in.
    runner.binary = "/opt/homebrew/bin/dws";
    runner.execHandler = () => ({ authenticated: false });
    expect(await channel.setup?.check()).toEqual({
      checks: [
        { id: "dws_installed", state: "ok" },
        { id: "dws_logged_in", state: "missing" },
      ],
    });

    // Action: login.
    await channel.setup?.act("login");
    expect(runner.execCalls.at(-1)?.args.slice(0, 2)).toEqual(["auth", "login"]);

    // Installed and logged in.
    runner.execHandler = () => ({ authenticated: true, user_id: "u1", user_name: "Alice" });
    expect(await channel.setup?.check()).toEqual({
      checks: [
        { id: "dws_installed", state: "ok" },
        { id: "dws_logged_in", state: "ok" },
      ],
    });
  });

  it("onboards by running auth login when unauthenticated, then re-checks status and contact", async () => {
    const runner = new FakeDwsRunner();
    let loggedIn = false;
    runner.execHandler = (args) => {
      if (args[0] === "auth" && args[1] === "status") {
        if (!loggedIn) return { authenticated: false };
        return {
          authenticated: true,
          user_id: "staff_1",
          user_name: "Alice",
          corp_id: "corp_1",
          corp_name: "Acme",
        };
      }
      if (args[0] === "auth" && args[1] === "login") {
        loggedIn = true;
        return { ok: true };
      }
      if (args[0] === "contact") {
        return { orgEmployeeModel: { userId: "staff_1", orgUserName: "Alice", openDingTalkId: "odt_1" } };
      }
      return {};
    };

    const channel = dingtalkPersonalChannel({ runner });
    const events: OnboardingEvent[] = [];
    for await (const ev of channel.onboard(undefined, new AbortController().signal)) {
      events.push(ev);
    }

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      kind: "succeeded",
      credentials: {
        userId: "staff_1",
        userName: "Alice",
        corpId: "corp_1",
        corpName: "Acme",
        openDingTalkId: "odt_1",
      },
      bot: { id: "odt_1", name: "Alice", senderId: "odt_1" },
      ownerId: "odt_1",
    });
    expect(runner.execCalls.map((c) => c.args.slice(0, 2))).toEqual([
      ["auth", "status"],
      ["auth", "login"],
      ["auth", "status"],
      ["contact", "user"],
    ]);
  });

  it("unwraps result[0].orgEmployeeModel from real dws contact user get-self responses", async () => {
    const runner = new FakeDwsRunner();
    runner.execHandler = (args) => {
      if (args[0] === "auth" && args[1] === "status") {
        return {
          success: true,
          authenticated: true,
          user_id: "116759226639811031",
          user_name: "黄宝成",
          corp_id: "ding8bbf",
          corp_name: "众联成业",
        };
      }
      if (args[0] === "contact") {
        return {
          success: true,
          result: [
            {
              isAdmin: true,
              orgEmployeeModel: {
                openDingTalkId: "DvkRealOpenId123",
                orgUserName: "黄宝成",
                userId: "116759226639811031",
              },
            },
          ],
        };
      }
      return {};
    };

    const channel = dingtalkPersonalChannel({ runner });
    const events: OnboardingEvent[] = [];
    for await (const ev of channel.onboard(undefined, new AbortController().signal)) {
      events.push(ev);
    }

    expect(events[0]).toMatchObject({
      kind: "succeeded",
      credentials: {
        userId: "116759226639811031",
        openDingTalkId: "DvkRealOpenId123",
      },
      bot: {
        id: "DvkRealOpenId123",
        name: "黄宝成",
        senderId: "DvkRealOpenId123",
      },
      ownerId: "DvkRealOpenId123",
    });
  });

  it("maps setup install and login failures to structured MingleError codes and passes --yes on login", async () => {
    const runner = new FakeDwsRunner();
    const channel = dingtalkPersonalChannel({ runner });

    // Missing dws when clicking login -> dws_not_found.
    runner.binary = undefined;
    await expect(channel.setup?.act("login")).rejects.toMatchObject({
      name: "MingleError",
      code: "dws_not_found",
    });

    // Install failures classify network / permission / generic cleanly.
    runner.installDws = async () => {
      throw new DwsCliError({ message: "curl: (6) Could not resolve host", reason: "install_failed" });
    };
    await expect(channel.setup?.act("install")).rejects.toMatchObject({
      name: "MingleError",
      code: "dws_install_network",
    });

    runner.installDws = async () => {
      throw new DwsCliError({ message: "npm error EACCES: permission denied", reason: "install_failed" });
    };
    await expect(channel.setup?.act("install")).rejects.toMatchObject({
      name: "MingleError",
      code: "dws_install_permission",
    });

    // Login uses --yes and maps timeout vs generic failure to MingleError.
    runner.binary = "/opt/homebrew/bin/dws";
    runner.execHandler = () => {
      throw new DwsCliError({ message: "timed out", timedOut: true });
    };
    await expect(channel.setup?.act("login")).rejects.toMatchObject({
      name: "MingleError",
      code: "dws_login_timeout",
    });
    expect(runner.execCalls.at(-1)?.args).toContain("--yes");

    runner.execHandler = () => {
      throw new DwsCliError({ message: "OAuth callback refused", exitCode: 1 });
    };
    const err = await channel.setup?.act("login").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MingleError);
    expect((err as MingleError).code).toBe("dws_login_failed");
  });

  it("augments minimal Finder PATH with bundled node and standard bin directories", () => {
    const env = buildDwsExecEnv(
      { PATH: "/usr/bin:/bin" },
      {
        platform: "darwin",
        home: "/Users/alice",
        execPath: "/Applications/Mingle Ding.app/Contents/Resources/node/bin/node",
        binaryPath: "/Users/alice/.nvm/versions/node/v22.14.0/bin/dws",
      },
    );
    const entries = (env.PATH ?? "").split(":");
    expect(entries).toContain("/usr/bin");
    expect(entries).toContain("/Users/alice/.nvm/versions/node/v22.14.0/bin");
    expect(entries).toContain("/Applications/Mingle Ding.app/Contents/Resources/node/bin");
    expect(entries).toContain("/Users/alice/.local/bin");
    expect(entries).toContain("/opt/homebrew/bin");
    expect(entries).toContain("/usr/local/bin");
  });

  it("discovers dws across nvm, volta, pnpm on macOS and native/npm/cmd shims on Windows", async () => {
    // macOS nvm newest version wins.
    const nvmHit = await findDwsBinary({
      env: { PATH: "/usr/bin:/bin" },
      home: "/Users/alice",
      platform: "darwin",
      listDir: (dir) => (dir === "/Users/alice/.nvm/versions/node" ? ["v20.11.0", "v22.14.0"] : []),
      exists: async (p) =>
        p === "/Users/alice/.nvm/versions/node/v22.14.0/bin/dws" ||
        p === "/Users/alice/.nvm/versions/node/v20.11.0/bin/dws",
    });
    expect(nvmHit).toBe("/Users/alice/.nvm/versions/node/v22.14.0/bin/dws");

    // macOS pnpm global bin.
    const pnpmHit = await findDwsBinary({
      env: { PATH: "/usr/bin:/bin" },
      home: "/Users/alice",
      platform: "darwin",
      listDir: () => [],
      exists: async (p) => p === "/Users/alice/Library/pnpm/dws",
    });
    expect(pnpmHit).toBe("/Users/alice/Library/pnpm/dws");

    // Windows prefers native vendored dws.exe inside npm global package over dws.cmd.
    const winVendor = await findDwsBinary({
      env: {
        Path: "C:\\Windows\\System32",
        APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      },
      home: "C:\\Users\\Alice",
      platform: "win32",
      exists: async (p) =>
        p.endsWith("vendor/dws.exe") ||
        p.endsWith("vendor\\dws.exe") ||
        p.endsWith("npm/dws.cmd") ||
        p.endsWith("npm\\dws.cmd"),
    });
    expect(winVendor).toMatch(/vendor[/\\]dws\.exe$/);

    // Windows falls back to dws.cmd when only shim exists, and flags shell: true for .cmd/.bat.
    const winCmd = await findDwsBinary({
      env: { Path: "C:\\Tools", APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
      home: "C:\\Users\\Alice",
      platform: "win32",
      exists: async (p) => p.endsWith("npm/dws.cmd") || p.endsWith("npm\\dws.cmd"),
    });
    expect(winCmd).toMatch(/dws\.cmd$/);
    expect(needsWindowsCmdShell("C:\\Users\\Alice\\AppData\\Roaming\\npm\\dws.cmd", "win32")).toBe(true);
    expect(needsWindowsCmdShell("C:\\Users\\Alice\\.local\\bin\\dws.exe", "win32")).toBe(false);
    expect(needsWindowsCmdShell("/opt/homebrew/bin/dws", "darwin")).toBe(false);
  });
});

// ------------------------------------------------------ stream mode & retries

describe("stream mode, dedup upgrade, 0/2/1 retry budget, and fallback", () => {
  it("waits for [event] ready, delivers messages, coalesces group_all+at, and closes with SIGTERM", async () => {
    vi.useFakeTimers();
    const runner = new FakeDwsRunner();
    const { events, messages, states } = makeEvents();
    const channel = dingtalkPersonalChannel({ runner, coalesceWindowMs: 150 });

    const conn = (await channel.connect(DEFAULT_CREDS, events)) as DingtalkPersonalConnection;
    expect(runner.streams).toHaveLength(1);
    const stream = streamAt(runner, 0);
    expect(stream.args).toEqual(["event", "consume", ...DWS_STREAM_EVENTS, "--flatten", "--format", "ndjson"]);

    // Subscription line alone must NOT mark connected.
    stream.emitStderr("[event] subscription event_key=user_im_message_receive_group_all subscribe_id=s1\n");
    expect(states).toEqual([{ kind: "connecting" }]);

    // Ready line transitions to connected.
    stream.emitStderr("[event] ready event_count=3 bus_pid=1001\n");
    expect(states).toEqual([{ kind: "connecting" }, { kind: "connected" }]);

    // 1. Within 150ms coalescing window: group_all followed by at -> single upgraded delivery.
    stream.emitStdout(
      `${JSON.stringify({
        type: "user_im_message_receive_group_all",
        message_id: "msg_coalesce",
        conversation_id: "cidGroup123",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "please take a look",
        event_time: 1700000100000,
      })}\n`,
    );
    expect(messages).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(50);
    stream.emitStdout(
      `${JSON.stringify({
        type: "user_im_message_receive_at",
        message_id: "msg_coalesce",
        conversation_id: "cidGroup123",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "please take a look",
        event_time: 1700000100000,
      })}\n`,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      platformId: "msg_coalesce",
      addressedToBot: true,
      mentioned: true,
    });

    // Even after 150ms passes, no duplicate is emitted.
    await vi.advanceTimersByTimeAsync(200);
    expect(messages).toHaveLength(1);

    // 2. Late `at` after coalescing window still upgrades via EventDeduper (never silently dropped).
    stream.emitStdout(
      `${JSON.stringify({
        type: "user_im_message_receive_group_all",
        message_id: "msg_late_at",
        conversation_id: "cidGroup123",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "need help",
      })}\n`,
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ platformId: "msg_late_at", mentioned: false, addressedToBot: false });

    stream.emitStdout(
      `${JSON.stringify({
        type: "user_im_message_receive_at",
        message_id: "msg_late_at",
        conversation_id: "cidGroup123",
        sender: "Bob",
        sender_open_dingtalk_id: "odt_bob",
        content: "need help",
      })}\n`,
    );
    expect(messages).toHaveLength(3);
    expect(messages[2]).toMatchObject({ platformId: "msg_late_at", mentioned: true, addressedToBot: true });

    // Graceful close calls stop() (SIGTERM).
    await conn.close();
    expect(stream.stopped).toBe(true);
    expect(stream.stopCalls).toBe(1);
  });

  it("enforces retryable=false -> 0 retries and immediately falls back to poll mode", async () => {
    vi.useFakeTimers();
    const runner = new FakeDwsRunner();
    runner.execHandler = (args) => {
      if (args[1] === "+conversation-list") return { conversations: [] };
      return { messages: [], complete: true, hasMore: false };
    };
    const { events, states } = makeEvents();
    const channel = dingtalkPersonalChannel({ runner, retryDelayMs: 500 });

    const conn = (await channel.connect(DEFAULT_CREDS, events)) as DingtalkPersonalConnection;
    expect(runner.streams).toHaveLength(1);

    streamAt(runner, 0).emitStderr(
      `${JSON.stringify({ error: { reason: "terminal_hold", retryable: false, message: "forbidden" } })}\n`,
    );
    streamAt(runner, 0).emitExit(1);

    // 0 retries: no second stream spawned; immediately connected in poll mode.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runner.streams).toHaveLength(1);
    expect(states).toEqual([{ kind: "connecting" }, { kind: "connected" }]);
    expect(runner.execCalls.some((c) => c.args[1] === "+conversation-list")).toBe(true);

    await conn.close();
  });

  it("enforces retryable=true -> max 2 retries respecting retry_after_seconds, then falls back to poll", async () => {
    vi.useFakeTimers();
    const runner = new FakeDwsRunner();
    runner.execHandler = (args) => {
      if (args[1] === "+conversation-list") return { conversations: [] };
      return { messages: [], complete: true, hasMore: false };
    };
    const { events, states } = makeEvents();
    const channel = dingtalkPersonalChannel({ runner, retryDelayMs: 1_000 });

    const conn = (await channel.connect(DEFAULT_CREDS, events)) as DingtalkPersonalConnection;
    expect(runner.streams).toHaveLength(1);

    // Attempt 1 fails with retryable=true, retry_after_seconds=5.
    streamAt(runner, 0).emitStderr(
      `${JSON.stringify({ error: { retryable: true, retry_after_seconds: 5, message: "busy" } })}\n`,
    );
    streamAt(runner, 0).emitExit(1);

    await vi.advanceTimersByTimeAsync(4_900);
    expect(runner.streams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(runner.streams).toHaveLength(2);

    // Attempt 2 fails with retryable=true, retry_after_seconds=3.
    streamAt(runner, 1).emitStderr(
      `${JSON.stringify({ error: { retryable: true, retry_after_seconds: 3, message: "busy" } })}\n`,
    );
    streamAt(runner, 1).emitExit(1);

    await vi.advanceTimersByTimeAsync(2_900);
    expect(runner.streams).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(runner.streams).toHaveLength(3);

    // Attempt 3 fails -> retry budget (2 retries) exhausted -> falls back to poll mode!
    streamAt(runner, 2).emitStderr(
      `${JSON.stringify({ error: { retryable: true, retry_after_seconds: 3, message: "busy" } })}\n`,
    );
    streamAt(runner, 2).emitExit(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(runner.streams).toHaveLength(3);
    expect(states).toEqual([
      { kind: "connecting" },
      { kind: "reconnecting", attempt: 1 },
      { kind: "reconnecting", attempt: 2 },
      { kind: "connected" },
    ]);
    expect(runner.execCalls.some((c) => c.args[1] === "+conversation-list")).toBe(true);

    await conn.close();
  });

  it("enforces unknown retryable -> max 1 retry, then falls back to poll", async () => {
    vi.useFakeTimers();
    const runner = new FakeDwsRunner();
    runner.execHandler = () => ({ conversations: [] });
    const { events, states } = makeEvents();
    const channel = dingtalkPersonalChannel({ runner, retryDelayMs: 200 });

    const conn = (await channel.connect(DEFAULT_CREDS, events)) as DingtalkPersonalConnection;
    expect(runner.streams).toHaveLength(1);

    // Attempt 1 fails with unknown error.
    streamAt(runner, 0).emitStderr("unexpected crash\n");
    streamAt(runner, 0).emitExit(1);

    await vi.advanceTimersByTimeAsync(250);
    expect(runner.streams).toHaveLength(2);

    // Attempt 2 fails -> max 1 retry reached -> falls back to poll!
    streamAt(runner, 1).emitStderr("unexpected crash again\n");
    streamAt(runner, 1).emitExit(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(runner.streams).toHaveLength(2);
    expect(states).toEqual([{ kind: "connecting" }, { kind: "reconnecting", attempt: 1 }, { kind: "connected" }]);

    await conn.close();
  });

  it("evaluates dws event status payload and restarts wedged streams after two consecutive failed checks", async () => {
    vi.useFakeTimers();
    const healthyPayload = {
      bus: {
        entry: { state: "running" },
        live: {
          source_state: { state: "connected" },
          consumers: DWS_STREAM_EVENTS.map((ev) => ({ pid: 5555, event_types: [ev] })),
        },
      },
    };
    expect(evaluateDwsStreamStatus(healthyPayload, new Set([4242, 5555])).ok).toBe(true);
    expect(evaluateDwsStreamStatus(healthyPayload, new Set([9999])).ok).toBe(false);
    expect(
      evaluateDwsStreamStatus(
        {
          bus: {
            entry: { state: "running" },
            live: { source_state: { state: "disconnected" }, consumers: [] },
          },
        },
        new Set([4242]),
      ).ok,
    ).toBe(false);

    const runner = new FakeDwsRunner();
    runner.childPids = [5555];
    let statusCalls = 0;
    runner.execHandler = (args) => {
      if (args[0] === "event" && args[1] === "status") {
        statusCalls += 1;
        // First check healthy, next two checks wedged (missing consumer PID), then healthy again.
        if (statusCalls === 1 || statusCalls >= 4) return healthyPayload;
        return {
          bus: {
            entry: { state: "running" },
            live: { source_state: { state: "connected" }, consumers: [] },
          },
        };
      }
      return {};
    };
    const { events } = makeEvents();
    const channel = dingtalkPersonalChannel({
      runner,
      retryDelayMs: 100,
      streamHealthIntervalMs: 1_000,
      streamHealthRetryWaitMs: 200,
    });
    const conn = await channel.connect(DEFAULT_CREDS, events);
    const first = streamAt(runner, 0);
    first.emitStderr("[event] ready event_count=3 bus_pid=100\n");

    // 1st health check (t=1000ms): healthy -> stream stays alive.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(statusCalls).toBe(1);
    expect(first.stopCalls).toBe(0);

    // 2nd health check (t=2000ms): suspect strike 1 -> recheck scheduled in 200ms, NOT stopped yet.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(statusCalls).toBe(2);
    expect(first.stopCalls).toBe(0);

    // Confirmation check (t=2200ms): strike 2 -> graceful stop() -> reconnect spawns stream #2.
    await vi.advanceTimersByTimeAsync(200);
    expect(statusCalls).toBe(3);
    expect(first.stopCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(150);
    expect(runner.streams).toHaveLength(2);

    await conn.close();
  });

  it("supports one-click dws installation via setup.act('install')", async () => {
    const runner = new FakeDwsRunner();
    runner.binary = undefined;
    runner.execHandler = () => ({ authenticated: false });
    const channel = dingtalkPersonalChannel({ runner });
    expect(channel.setup?.actions).toContain("install");

    const before = await channel.setup?.check();
    expect(before?.checks).toEqual([
      { id: "dws_installed", state: "missing" },
      { id: "dws_logged_in", state: "unknown" },
    ]);

    await channel.setup?.act?.("install");
    expect(runner.installCalls).toBe(1);

    const after = await channel.setup?.check();
    expect(after?.checks).toEqual([
      { id: "dws_installed", state: "ok" },
      { id: "dws_logged_in", state: "missing" },
    ]);
  });
});

// -------------------------------------------------- poll mode & mode switching

describe("poll mode overlap, cursor safety, and updateListenConfig", () => {
  it("uses 2-minute overlap, deduplicates, and only advances cursor when complete===true && hasMore===false", async () => {
    vi.useFakeTimers();
    let clock = Date.parse("2026-08-31T10:10:00.000Z");
    const runner = new FakeDwsRunner();
    let pollRound = 0;
    const startArgsSeen: string[] = [];

    runner.execHandler = (args) => {
      if (args[1] === "+conversation-list") {
        return {
          conversations: [{ openConversationId: "cidGroup123", type: "group", title: "Eng" }],
        };
      }
      if (args[1] === "+chat-messages") {
        pollRound += 1;
        const startIdx = args.indexOf("--start");
        const startVal = startIdx >= 0 ? args[startIdx + 1] : undefined;
        if (startVal) startArgsSeen.push(startVal);

        if (pollRound === 1) {
          // Incomplete response -> cursor MUST NOT advance!
          return {
            complete: false,
            hasMore: true,
            messages: [
              {
                messageId: "p1",
                conversationId: "cidGroup123",
                text: "first",
                sender: "Bob",
                senderId: "odt_bob",
                createTime: "2026-08-31T10:09:30.000Z",
              },
            ],
          };
        }
        if (pollRound === 2) {
          // Complete response re-delivering p1 (overlap) plus p2 -> cursor advances now.
          return {
            complete: true,
            hasMore: false,
            messages: [
              {
                messageId: "p1",
                conversationId: "cidGroup123",
                text: "first",
                sender: "Bob",
                senderId: "odt_bob",
                createTime: "2026-08-31T10:09:30.000Z",
              },
              {
                messageId: "p2",
                conversationId: "cidGroup123",
                text: "second",
                sender: "Bob",
                senderId: "odt_bob",
                createTime: "2026-08-31T10:10:30.000Z",
              },
            ],
          };
        }
        return { complete: true, hasMore: false, messages: [] };
      }
      return {};
    };

    const { events, messages } = makeEvents();
    const channel = dingtalkPersonalChannel({
      runner,
      listenConfig: { mode: "poll", pollIntervalMs: 60_000 },
      now: () => clock,
    });

    const conn = (await channel.connect(DEFAULT_CREDS, events)) as DingtalkPersonalConnection;

    // Round 1 at 10:10:00 -> start should be 10:08:00 (2m overlap).
    await vi.advanceTimersByTimeAsync(10);
    expect(messages.map((m) => m.platformId)).toEqual(["p1"]);
    expect(startArgsSeen[0]).toBe("2026-08-31T10:08:00.000Z");

    // Round 2 at 10:11:00 -> since Round 1 was incomplete, start MUST STILL be 10:08:00!
    clock = Date.parse("2026-08-31T10:11:00.000Z");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(startArgsSeen[1]).toBe("2026-08-31T10:08:00.000Z");
    // p1 deduplicated, p2 delivered.
    expect(messages.map((m) => m.platformId)).toEqual(["p1", "p2"]);

    // Round 3 at 10:12:00 -> Round 2 was complete at 10:11:00, so cursor advanced to 10:11:00 -> start is 10:09:00!
    clock = Date.parse("2026-08-31T10:12:00.000Z");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(startArgsSeen[2]).toBe("2026-08-31T10:09:00.000Z");

    await conn.close();
  });

  it("switches dynamically between stream and poll via updateListenConfig", async () => {
    vi.useFakeTimers();
    const runner = new FakeDwsRunner();
    runner.execHandler = () => ({ conversations: [] });
    const { events } = makeEvents();
    const channel = dingtalkPersonalChannel({ runner });

    const conn = (await channel.connect(DEFAULT_CREDS, events)) as DingtalkPersonalConnection;
    expect(runner.streams).toHaveLength(1);
    streamAt(runner, 0).emitStderr("[event] ready event_count=3 bus_pid=10\n");

    // Switch stream -> poll.
    conn.updateListenConfig({ mode: "poll", pollIntervalMs: 300_000 });
    await vi.advanceTimersByTimeAsync(20);
    expect(streamAt(runner, 0).stopped).toBe(true);
    expect(runner.execCalls.some((c) => c.args[1] === "+conversation-list")).toBe(true);

    // Switch poll -> stream.
    conn.updateListenConfig({ mode: "stream", pollIntervalMs: 300_000 });
    await vi.advanceTimersByTimeAsync(20);
    expect(runner.streams).toHaveLength(2);

    await conn.close();
    expect(streamAt(runner, 1).stopped).toBe(true);
  });
});

// ----------------------------------------- send, listMembers, and download

describe("send, listMembers, and download", () => {
  it("sends with --as user --ai-tag --idempotency-key, real @ mentions, DM targets, quoted reply + fallback, and files", async () => {
    const runner = new FakeDwsRunner();
    let replyShouldFail = false;
    runner.execHandler = (args) => {
      if (args[1] === "+messages-reply") {
        if (replyShouldFail) {
          throw new DwsCliError({ message: "reply unsupported", reason: "unsupported" });
        }
        return { messageId: "reply_msg_1" };
      }
      if (args[1] === "+messages-send") {
        return { messageId: "sent_msg_1" };
      }
      return {};
    };

    const { events } = makeEvents();
    const channel = dingtalkPersonalChannel({
      runner,
      listenConfig: { mode: "poll", pollIntervalMs: 60_000 },
    });
    const conn = await channel.connect(DEFAULT_CREDS, events);

    // 1. Group message with real @ mentions rendered as <@id>.
    const mentionRes = await conn.send({
      chat: GROUP_CHAT,
      text: "Hello @Bob and @Carol, please review",
      mentions: [
        { id: "odt_bob", name: "Bob" },
        { id: "odt_carol", name: "Carol" },
      ],
    });
    expect(mentionRes).toEqual({ kind: "sent", platformId: "sent_msg_1" });
    const sendCall = runner.execCalls.find((c) => c.args[1] === "+messages-send");
    expect(sendCall?.args).toContain("--as");
    expect(sendCall?.args).toContain("user");
    expect(sendCall?.args).toContain("--ai-tag");
    expect(sendCall?.args).toContain("--yes");
    expect(sendCall?.args).toContain("--group");
    expect(sendCall?.args).toContain("cidGroup123");
    expect(sendCall?.args).toContain("--at-open-dingtalk-ids");
    expect(sendCall?.args).toContain("odt_bob,odt_carol");
    expect(sendCall?.args).toContain("Hello <@odt_bob> and <@odt_carol>, please review");
    const idempIdx = sendCall?.args.indexOf("--idempotency-key") ?? -1;
    expect(idempIdx).toBeGreaterThan(-1);
    expect(sendCall?.args[idempIdx + 1]).toMatch(/^[0-9a-f-]{36}$/);

    // 2. Direct user DM uses --open-dingtalk-id.
    await conn.send({ chat: DM_USER_CHAT, text: "Ping" });
    const dmCall = runner.execCalls.at(-1);
    expect(dmCall?.args).toContain("--open-dingtalk-id");
    expect(dmCall?.args).toContain("odt_bob");

    // 3. Plain-text quoted reply without mentions/files uses +messages-reply.
    const replyRes = await conn.send({
      chat: GROUP_CHAT,
      text: "Got it",
      replyTo: "orig_msg_9",
    });
    expect(replyRes).toEqual({ kind: "sent", platformId: "reply_msg_1" });
    const replyCall = runner.execCalls.at(-1);
    expect(replyCall?.args.slice(0, 6)).toEqual([
      "chat",
      "+messages-reply",
      "--group",
      "cidGroup123",
      "--message-id",
      "orig_msg_9",
    ]);
    expect(replyCall?.args).toContain("--content");
    expect(replyCall?.args).toContain("Got it");

    // 4. Quoted reply fallback to +messages-send when +messages-reply fails.
    replyShouldFail = true;
    const fallbackRes = await conn.send({
      chat: GROUP_CHAT,
      text: "Fallback text",
      replyTo: "orig_msg_10",
    });
    expect(fallbackRes).toEqual({
      kind: "sent",
      platformId: "sent_msg_1",
      degraded: ["quote_dropped"],
    });
    expect(runner.execCalls.at(-1)?.args[1]).toBe("+messages-send");

    // 5. Attachment sending passes --file with cwd for absolute path.
    await conn.send({
      chat: GROUP_CHAT,
      text: "See report",
      files: [{ path: "/tmp/reports/q3.pdf" }],
    });
    const fileCall = runner.execCalls.at(-1);
    expect(fileCall?.args).toContain("--file");
    expect(fileCall?.args).toContain("q3.pdf");
    expect(fileCall?.options?.cwd).toBe("/tmp/reports");

    await conn.close();
  });

  it("listMembers returns users/bots with isBot flags and throws fail-closed on incomplete responses", async () => {
    const runner = new FakeDwsRunner();
    const { events } = makeEvents();
    const channel = dingtalkPersonalChannel({
      runner,
      listenConfig: { mode: "poll", pollIntervalMs: 60_000 },
    });
    const conn = await channel.connect(DEFAULT_CREDS, events);

    runner.execHandler = (args) => {
      if (args[1] === "+chat-members-list") {
        return {
          complete: true,
          hasMore: false,
          failures: [],
          buckets: {
            users: {
              complete: true,
              hasMore: false,
              items: [{ openDingTalkId: "odt_bob", nick: "Bob" }],
            },
            bots: {
              complete: true,
              hasMore: false,
              items: [{ openBotId: "bot_ci", name: "CI Bot" }],
            },
          },
        };
      }
      return {};
    };

    const members = await conn.listMembers(GROUP_CHAT);
    expect(members).toEqual([
      { id: "odt_bob", name: "Bob", isBot: false },
      { id: "bot_ci", name: "CI Bot", isBot: true },
    ]);

    // Fail closed when complete=false or hasMore=true or failures non-empty.
    runner.execHandler = () => ({ complete: false, hasMore: true, users: [], bots: [] });
    await expect(conn.listMembers(GROUP_CHAT)).rejects.toThrow(/Incomplete/i);

    runner.execHandler = () => ({ complete: true, hasMore: false, failures: ["page 2 failed"], users: [], bots: [] });
    await expect(conn.listMembers(GROUP_CHAT)).rejects.toThrow(/failures/i);

    await conn.close();
  });

  it("download invokes dws chat message download-media with decoded handle metadata", async () => {
    const runner = new FakeDwsRunner();
    const { events } = makeEvents();
    const channel = dingtalkPersonalChannel({
      runner,
      listenConfig: { mode: "poll", pollIntervalMs: 60_000 },
    });
    const conn = await channel.connect(DEFAULT_CREDS, events);

    const handleId = encodeAttachmentHandle({
      type: "mediaId",
      resourceId: "media_abc",
      messageId: "msg_123",
      conversationId: "cidGroup123",
    });

    await conn.download({ id: handleId, name: "photo.png" }, "/tmp/out/photo.png");
    const dlCall = runner.execCalls.at(-1);
    expect(dlCall?.args).toEqual([
      "chat",
      "message",
      "download-media",
      "--type",
      "mediaId",
      "--resource-id",
      "media_abc",
      "--message-id",
      "msg_123",
      "--open-conversation-id",
      "cidGroup123",
      "--output",
      "/tmp/out/photo.png",
      "--format",
      "json",
    ]);

    await conn.close();
  });
});

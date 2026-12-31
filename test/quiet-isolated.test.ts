import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkMatch, outcome } from "../src/core/check.ts";
import type { MingleError } from "../src/core/errors.ts";
import { parseQuiet, quietUntil } from "../src/core/quiet.ts";
import { messageIds, type Rig, rig, runCli, runCliNode, until } from "./helpers.ts";

/**
 * Runtime for heavy, always-on agents (docs/spec.md 4.6, MING-297): `--check --match`, isolated
 * rounds (`--isolated`) and quiet hours.
 */

const at = (h: number, m: number, dayOffset = 0) => {
  const d = new Date(2026, 11, 30, h, m, 0, 0);
  d.setDate(d.getDate() + dayOffset);
  return d.getTime();
};
const pad = (n: number) => String(n).padStart(2, "0");
const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** A quiet window from an hour before `now` to an hour after it, in local time. */
const around = (now = Date.now()) => `${hhmm(now - 3_600_000)}-${hhmm(now + 3_600_000)}`;
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as MingleError).code;
  }
  return undefined;
};

describe("quiet hours, pure", () => {
  it("normalizes a window, turns it off, and refuses anything else", () => {
    expect(parseQuiet("0:30-8:30")).toBe("00:30-08:30");
    expect(parseQuiet(" 23:00 - 07:00 ")).toBe("23:00-07:00");
    expect(parseQuiet("off")).toBeNull();
    expect(parseQuiet(null)).toBeNull();
    expect(parseQuiet("")).toBeNull();
    for (const bad of ["24:00-08:00", "08:00-08:00", "8-9", "12:60-13:00", 5])
      expect(code(() => parseQuiet(bad))).toBe("quiet_invalid");
  });

  it("knows when a window that crosses midnight ends", () => {
    const w = "23:00-07:00";
    expect(quietUntil(w, at(23, 30))).toBe(at(7, 0, 1));
    expect(quietUntil(w, at(6, 59))).toBe(at(7, 0));
    expect(quietUntil(w, at(23, 0))).toBe(at(7, 0, 1));
    expect(quietUntil(w, at(7, 0))).toBeUndefined();
    expect(quietUntil(w, at(12, 0))).toBeUndefined();
  });

  it("knows when a window within one day ends", () => {
    const w = "12:30-14:00";
    expect(quietUntil(w, at(12, 30))).toBe(at(14, 0));
    expect(quietUntil(w, at(13, 59))).toBe(at(14, 0));
    expect(quietUntil(w, at(14, 0))).toBeUndefined();
    expect(quietUntil(w, at(3, 0))).toBeUndefined();
    expect(quietUntil(null, at(13, 0))).toBeUndefined();
  });
});

describe("--match, pure", () => {
  it("accepts a regular expression and refuses a broken or long one", () => {
    expect(checkMatch(" finished|failed ")).toBe("finished|failed");
    expect(code(() => checkMatch("(unclosed"))).toBe("match_invalid");
    expect(code(() => checkMatch("a".repeat(501)))).toBe("match_too_long");
    expect(code(() => checkMatch(""))).toBe("match_required");
  });

  it("says whether the whole output matches", () => {
    const run = (stdout: string, match?: string) =>
      outcome({ code: 0, stdout, stderr: "", killed: undefined } as never, match);
    expect(run("state: merged\n", "merged|closed")).toMatchObject({ ok: true, matched: true });
    expect(run("state: open", "merged|closed")).toMatchObject({ ok: true, matched: false });
    expect(run("state: open")).not.toHaveProperty("matched");
  });
});

describe("reminders for always-on agents", () => {
  let current: Rig | undefined;
  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  it("--match wakes only when the output changes into one that matches", async () => {
    let env: Record<string, string> = {};
    const out: Record<string, { stdout: string; stderr: string }> = {};
    const woken: string[] = [];
    current = await rig(async (t) => {
      env = t.options.env as Record<string, string>;
      if (t.input.startsWith("[reminder=")) {
        woken.push(t.input);
        return;
      }
      const [id] = messageIds(t.input);
      const set = (...args: string[]) => runCliNode(env, ["reminder", "set", ...args]);
      out.watch = await set(
        "Tell them it merged",
        "--every",
        "5m",
        "--check",
        "node state.js",
        "--match",
        "merged|closed",
        "--once",
        "--from",
        id as string,
      );
      out.already = await set("Already there", "--every", "5m", "--check", "node state.js", "--match", "todo");
      out.broken = await set("x", "--every", "5m", "--check", "node state.js", "--match", "(oops");
      out.alone = await set("x", "--every", "5m", "--match", "done");
      // A --match added to a running check by edit also says when the output already matches.
      const plain = await set("Plain", "--every", "5m", "--check", "node state.js");
      const plainId = /^set (\w+)/.exec(plain.stdout)?.[1] as string;
      out.edited = await runCliNode(env, ["reminder", "edit", plainId, "--match", "todo"]);
      await runCli(env, ["message", "reply", id as string], "Will do.");
    });
    const { channel, mingle, agentId } = current;
    const home = mingle.homeDir(mingle.store.agent(agentId) as { slug: string });
    writeFileSync(
      join(home, "state.js"),
      `console.log("state: " + require("fs").readFileSync("state.txt", "utf8").trim());`,
    );
    const state = (s: string) => writeFileSync(join(home, "state.txt"), s);
    state("todo");
    channel.receive({ text: "tell me when PR 9 merges" });
    await until(() => channel.sent.length === 1);
    await until(() => !mingle.runtime(agentId)?.busy);

    expect(out.watch?.stdout).toMatch(
      /it fires when the output changes into one matching \/merged\|closed\/; now:\nstate: todo\n$/,
    );
    expect(out.watch?.stdout).not.toContain("already matches");
    expect(out.already?.stdout).toContain("current output already matches /todo/");
    expect(out.broken?.stderr).toMatch(/^error: match_invalid/);
    expect(out.edited?.stdout).toContain("current output already matches /todo/");
    expect(out.alone?.stderr).toMatch(/^error: check_required/);
    const watch = mingle.store.reminders(agentId).find((r) => r.body === "Tell them it merged");
    expect(watch?.check?.match).toBe("merged|closed");
    expect((await runCli(env, ["reminder", "list"])).stdout).toContain("match: /merged|closed/");
    // Only this one from here on.
    for (const r of mingle.store.reminders(agentId)) if (r.id !== watch?.id) mingle.store.deleteReminder(agentId, r.id);

    const start = Date.now();
    const tick = async (i: number) => {
      await until(() => !mingle.runtime(agentId)?.busy);
      mingle.fireReminders(start + i * 10 * 60_000);
      await mingle.checksSettled();
    };
    // Into an in-between state: the baseline moves, nobody is woken.
    state("in_progress");
    await tick(1);
    expect(woken).toEqual([]);
    const moved = mingle.store.reminder(agentId, watch?.id as string)?.check?.hash;
    // Failing is still told, --match or not.
    state("");
    writeFileSync(join(home, "state.js"), "process.exit(2)");
    for (let i = 2; i <= 4; i++) await tick(i);
    await until(() => woken.some((w) => w.includes("check=failing")));
    // Back to the same in-between state: no change, no wake.
    writeFileSync(
      join(home, "state.js"),
      `console.log("state: " + require("fs").readFileSync("state.txt", "utf8").trim());`,
    );
    state("in_progress");
    await tick(5);
    expect(mingle.store.reminder(agentId, watch?.id as string)?.check?.hash).toBe(moved);
    expect(woken.filter((w) => w.includes("check=changed"))).toEqual([]);
    // From the in-between state into the target: woken once, with the output, and --once ends it.
    state("merged");
    await tick(6);
    await until(() => woken.some((w) => w.includes("check=changed")));
    expect(woken.find((w) => w.includes("check=changed"))).toMatch(
      /Tell them it merged\nCheck output now:\nstate: merged/,
    );
    expect(mingle.store.reminder(agentId, watch?.id as string)?.nextFireAt).toBeNull();
  });

  it("an --isolated reminder runs in a one-off session and leaves the main one alone", async () => {
    let env: Record<string, string> = {};
    const rounds: { input: string; resume: unknown; token: string }[] = [];
    let hang: Promise<void> | undefined;
    current = await rig(async (t) => {
      if (t.input.startsWith("[mingle] This is an isolated round")) {
        const roundEnv = t.options.env as Record<string, string>;
        rounds.push({
          input: t.input,
          resume: (t.options as { resume?: unknown }).resume,
          token: roundEnv.MINGLE_TOKEN as string,
        });
        if (t.input.includes("Hang")) {
          hang = new Promise<void>((resolve) => {
            if (t.signal.aborted) resolve();
            t.signal.addEventListener("abort", () => resolve());
          });
          await hang;
          return;
        }
        if (t.input.includes("Report")) {
          const chat = /chat=(c\w+)/.exec(t.input)?.[1] as string;
          await runCli(roundEnv, ["message", "send", "--to", chat], "Disk at 91%.");
        }
        return;
      }
      env = t.options.env as Record<string, string>;
      const [id] = messageIds(t.input);
      if (!id) return;
      const chat = /chat=(c\w+)/.exec(t.input)?.[1] as string;
      const set = (body: string) =>
        runCli(env, ["reminder", "set", body, "--every", "30m", "--chat", chat, "--isolated"]);
      const quiet = await set("Patrol: all fine");
      if (quiet.code !== 0) throw new Error(quiet.stderr);
      await set("Report the disk");
      await set("Hang forever");
      await runCli(env, ["message", "reply", id], "Patrols set.");
    });
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "patrol the server every half hour" });
    await until(() => channel.sent.length === 1);
    await until(() => !mingle.runtime(agentId)?.busy);
    const chatId = mingle.store.agentChats(agentId)[0]?.id as string;
    mingle.store.setChatNote(chatId, "Status reports here: two lines at most.");
    expect((await runCli(env, ["reminder", "list"])).stdout).toMatch(/Patrol: all fine {2}\(in c\w+\) {2}\[isolated\]/);
    const session = mingle.store.agent(agentId)?.sessionId;
    const mainTurns = current.turns.length;

    const byBody = (body: string) => mingle.store.reminders(agentId).find((r) => r.body === body);
    const hangId = byBody("Hang forever")?.id as string;
    mingle.store.markReminderDue(hangId, Date.now() + 86_400_000);
    mingle.fireReminders(Date.now() + 31 * 60_000);
    await until(() => channel.sent.length === 2);
    await mingle.rounds.settled();
    expect(channel.sent[1]?.text).toBe("Disk at 91%.");
    expect(rounds).toHaveLength(2);
    for (const round of rounds) {
      expect(round.resume ?? null).toBeNull();
      expect(round.input).toMatch(/\[reminder=r\w+ chat=c\w+ time=.+\]\n(Patrol: all fine|Report the disk)/);
      expect(round.input).toContain("Status reports here: two lines at most.");
    }
    // Its token ended with the round.
    expect((await runCli({ ...env, MINGLE_TOKEN: rounds[0]?.token as string }, ["whoami"])).code).not.toBe(0);
    // The main session neither ran a turn nor moved to another conversation.
    expect(current.turns.length - rounds.length).toBe(mainTurns);
    expect(mingle.store.agent(agentId)?.sessionId).toBe(session);

    // One that hangs is stopped with the agent (`/stop`), leaving nothing running.
    mingle.store.markReminderDue(hangId, Date.now() - 1);
    mingle.fireReminders();
    await until(() => mingle.rounds.busy(agentId) === 1 && hang !== undefined);
    // While it runs, the same reminder does not start a second round.
    mingle.store.markReminderDue(hangId, Date.now() - 1);
    mingle.fireReminders();
    expect(mingle.rounds.busy(agentId)).toBe(1);
    expect(await mingle.stopAgent(agentId)).toBe(true);
    await hang;
    expect(mingle.rounds.busy(agentId)).toBe(0);

    // Turned back into an ordinary reminder, it fires in the main session again.
    expect(
      (await runCli(env, ["reminder", "edit", byBody("Patrol: all fine")?.id as string, "--no-isolated"])).code,
    ).toBe(0);
    expect(byBody("Patrol: all fine")?.isolated).toBe(false);
  });

  it("an isolated round stuck past the stall limit is let go, and pausing ends rounds", async () => {
    const aborted: string[] = [];
    let started = 0;
    current = await rig(
      async (t) => {
        if (t.input.startsWith("[mingle] This is an isolated round")) {
          started += 1;
          await new Promise<void>((resolve) => {
            if (t.signal.aborted) resolve();
            t.signal.addEventListener("abort", () => resolve());
          });
          aborted.push(t.input);
        }
      },
      { stallMs: 200 },
    );
    const { mingle, agentId } = current;
    const reminder = mingle.store.createReminder({
      agentId,
      body: "Stuck patrol",
      rule: "every:30m",
      timezone: "UTC",
      chatId: null,
      nextFireAt: Date.now() - 1,
      isolated: true,
    });
    mingle.fireReminders();
    await until(() => aborted.length === 1, 5_000);
    await mingle.rounds.settled();
    expect(mingle.rounds.busy(agentId)).toBe(0);

    mingle.store.markReminderDue(reminder.id, Date.now() - 1);
    mingle.fireReminders();
    await until(() => started === 2);
    await mingle.pauseAgent(agentId);
    await until(() => aborted.length === 2);
    expect(mingle.rounds.busy(agentId)).toBe(0);
  });

  it("quiet hours hold reminders to the window's end, once, but let urgent ones and people through", async () => {
    let env: Record<string, string> = {};
    const woken: string[] = [];
    const answered: string[] = [];
    current = await rig(async (t) => {
      env = t.options.env as Record<string, string>;
      if (t.input.startsWith("[reminder=")) {
        woken.push(t.input);
        return;
      }
      for (const id of messageIds(t.input)) {
        answered.push(t.input);
        await runCli(env, ["message", "reply", id], "here");
      }
    });
    const { channel, mingle, agentId, admin } = current;
    channel.receive({ text: "hello" });
    await until(() => channel.sent.length === 1);
    await until(() => !mingle.runtime(agentId)?.busy);

    // The agent sets it from its own session; the owner reads and changes it too.
    const window = around();
    const set = await runCli(env, ["agent", "quiet", window]);
    expect(set.stdout).toContain(`quiet hours ${window}`);
    expect(mingle.store.agent(agentId)?.quietHours).toBe(window);
    expect((await runCli(env, ["agent", "info"])).stdout).toContain(`quiet hours: ${window}`);
    expect((await runCli(env, ["whoami"])).stdout).toContain(`quiet hours: ${window}`);
    expect((await runCli(env, ["agent", "quiet", "25:00-01:00"])).code).not.toBe(0);
    const viewed = (await admin("GET", `/v1/admin/agents/${agentId}`)).json as { quietHours: string | null };
    expect(viewed.quietHours).toBe(window);
    expect((await admin("PUT", `/v1/admin/agents/${agentId}/quiet`, { window: "08:00-08:00" })).status).toBe(400);

    const now = Date.now();
    const until_ = quietUntil(window, now) as number;
    const every = mingle.store.createReminder({
      agentId,
      body: "Half-hourly",
      rule: "every:30m",
      timezone: "UTC",
      chatId: null,
      nextFireAt: now - 1,
    });
    const urgent = mingle.store.createReminder({
      agentId,
      body: "Server down?",
      rule: "once",
      timezone: "UTC",
      chatId: null,
      nextFireAt: now - 1,
      urgent: true,
    });
    // Due again and again inside the window: held to its end every time, not fired.
    for (const t of [now, now + 30 * 60_000, now + 59 * 60_000]) mingle.fireReminders(t);
    await until(() => woken.some((w) => w.includes("Server down?")));
    expect(woken.some((w) => w.includes("Half-hourly"))).toBe(false);
    expect(mingle.store.reminder(agentId, every.id)?.nextFireAt).toBe(until_);
    expect(mingle.store.reminder(agentId, urgent.id)?.lastFiredAt).not.toBeNull();

    // Someone writing to the agent directly is answered at once.
    channel.receive({ text: "are you up?" });
    await until(() => channel.sent.length === 2);
    expect(answered.at(-1)).toContain("are you up?");

    // The window ends: it fires once, then keeps its rule.
    await until(() => !mingle.runtime(agentId)?.busy);
    mingle.fireReminders(until_);
    await until(() => woken.some((w) => w.includes("Half-hourly")));
    expect(woken.filter((w) => w.includes("Half-hourly"))).toHaveLength(1);
    expect(mingle.store.reminder(agentId, every.id)?.nextFireAt).toBe(until_ + 30 * 60_000);

    // Off from the CLI.
    expect((await runCli(env, ["agent", "quiet", "off"])).stdout).toContain("no quiet hours");
    expect(mingle.store.agent(agentId)?.quietHours).toBeNull();
  });

  it("quiet hours hold back a check and what is only overheard in a group", async () => {
    const heard: string[] = [];
    const woken: string[] = [];
    let env: Record<string, string> = {};
    current = await rig(
      async (t) => {
        env = t.options.env as Record<string, string>;
        if (t.input.includes("[mingle] Heard in")) heard.push(t.input);
        else if (t.input.startsWith("[reminder=")) woken.push(t.input);
        else for (const id of messageIds(t.input)) await runCli(env, ["message", "reply", id], "ok");
      },
      { hearing: { quietMs: 50, maxWaitMs: 500, gapMs: 0 } },
    );
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "hi @bot" });
    await until(() => channel.sent.length === 1);
    await until(() => !mingle.runtime(agentId)?.busy);
    const home = mingle.homeDir(mingle.store.agent(agentId) as { slug: string });
    writeFileSync(join(home, "state.txt"), "a");
    const reminder = mingle.store.createReminder({
      agentId,
      body: "Watch the file",
      rule: "every:5m",
      timezone: "UTC",
      chatId: null,
      nextFireAt: Date.now() - 1,
      check: { command: "cat state.txt", once: false, match: null, hash: "stale", until: null },
    });
    mingle.setQuietHours(agentId, around());

    // A check due in quiet hours does not run; the change waits.
    mingle.fireReminders();
    await mingle.checksSettled();
    expect(mingle.store.reminder(agentId, reminder.id)?.check?.hash).toBe("stale");
    // An urgent check runs and wakes it at once.
    mingle.store.db.prepare("UPDATE reminders SET urgent = 1 WHERE id = ?").run(reminder.id);
    mingle.store.markReminderDue(reminder.id, Date.now() - 1);
    mingle.fireReminders();
    await mingle.checksSettled();
    await until(() => woken.some((w) => w.includes("check=changed")));

    // Only overheard: not handed over while quiet.
    channel.receive({ text: "shall we start at 8?", addressedToBot: false });
    await new Promise((r) => setTimeout(r, 700));
    expect(heard).toEqual([]);
    channel.receive({ text: "or 9?", addressedToBot: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(heard).toEqual([]);
    // Quiet hours off (or over): what was held goes as one stretch.
    mingle.setQuietHours(agentId, null);
    await until(() => heard.length === 1, 5_000);
    expect(heard[0]).toContain("shall we start at 8?");
    expect(heard[0]).toContain("or 9?");
  });
});

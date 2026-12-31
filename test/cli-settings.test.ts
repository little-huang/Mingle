import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteTransport } from "../src/core/remotes.ts";
import type { Harness } from "../src/harness/harness.ts";
import { CLI_ENTRY, type Rig, rig, runCliNode, until } from "./helpers.ts";

/** Everything the console sets, from `mingle` (docs/spec.md 5.3 "设置与管理"). */

let current: Rig | undefined;
let scratch: string | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

type Result = { code: number; stdout: string; stderr: string };

/** The owner's CLI in a terminal: no agent session, the admin token from runtime.json. */
function ownerCli(r: Rig, args: string[], stdin = ""): Promise<Result> {
  writeFileSync(join(r.home, "runtime.json"), JSON.stringify({ url: r.url, adminToken: r.mingle.adminToken }));
  const env: NodeJS.ProcessEnv = { ...process.env, MINGLE_HOME: r.home };
  delete env.MINGLE_TOKEN;
  delete env.MINGLE_API;
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI_ENTRY, ...args], { env }, (error, stdout, stderr) =>
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end(stdin);
  });
}

/**
 * A rig whose agent stays silent, and the environment of its session, taken from its first turn.
 * The agent's session has no runtime.json: what it runs must work over its token alone, as on an
 * SSH host.
 */
async function session(options: Parameters<typeof rig>[1] = {}): Promise<{ r: Rig; env: Record<string, string> }> {
  let env: Record<string, string> | undefined;
  current = await rig(async (t) => {
    env ??= t.options.env as Record<string, string>;
  }, options);
  // From the owner when the rig names one: a stranger's message would wait to be let in.
  current.channel.receive({
    text: "@Alex hello",
    ...(options.owner ? { sender: { id: options.owner, name: "Olivia", isBot: false } } : {}),
  });
  const captured = await until(() => env);
  const home = mkdtempSync(join(tmpdir(), "mingle-cli-"));
  scratch = home;
  return { r: current, env: { ...captured, MINGLE_HOME: home } };
}

function file(name: string, bytes: Uint8Array): string {
  const path = join(scratch as string, name);
  writeFileSync(path, bytes);
  return path;
}

describe("mingle avatar", () => {
  it("lets an agent change and clear its own picture over its token", async () => {
    const { r, env } = await session();
    const set = await runCliNode(env, ["avatar", file("me.png", PNG)]);
    expect(set).toMatchObject({ code: 0 });
    expect(set.stdout).toContain("new picture");
    const avatar = r.mingle.agent(r.agentId).avatar;
    expect(avatar).toMatch(/\.png$/);

    const cleared = await runCliNode(env, ["avatar", "--clear", "--json"]);
    expect(cleared.code).toBe(0);
    expect(JSON.parse(cleared.stdout).avatar).toBeNull();
    expect(r.mingle.agent(r.agentId).avatar).toBeNull();
  });

  it("checks the format and size before uploading, and the server checks again", async () => {
    const { r, env } = await session();
    const svg = file("x.svg", new TextEncoder().encode("<svg/>"));
    expect((await runCliNode(env, ["avatar", svg])).stderr).toBe(
      "error: avatar_invalid\nnext: use a PNG, JPEG or WebP image\n",
    );
    const huge = new Uint8Array(2 * 1024 * 1024 + 1);
    huge.set(PNG);
    expect((await runCliNode(env, ["avatar", file("big.png", huge)])).stderr).toContain("error: avatar_too_large");
    expect((await runCliNode(env, ["avatar", join(scratch as string, "missing.png")])).stderr).toContain(
      "error: file_not_found",
    );
    // A client that skips the check meets the server's.
    const raw = await fetch(`${env.MINGLE_API}/v1/agent/avatar`, {
      method: "PUT",
      headers: { authorization: `Bearer ${env.MINGLE_TOKEN}`, "content-type": "image/png" },
      body: "<svg/>",
    });
    expect(raw.status).toBe(400);
    expect(r.mingle.agent(r.agentId).avatar).toBeNull();
  });

  it("sets another agent's picture from the owner's terminal, and needs a name outside a session", async () => {
    current = await rig(async () => {});
    scratch = mkdtempSync(join(tmpdir(), "mingle-cli-"));
    const r = current;
    expect(await ownerCli(r, ["agent", "avatar", r.agentId, file("a.png", PNG)])).toMatchObject({ code: 0 });
    expect(r.mingle.agent(r.agentId).avatar).toMatch(/\.png$/);
    const bare = await ownerCli(r, ["avatar", "--clear"]);
    expect(bare.stderr).toContain("error: agent_required\nnext: outside an agent's session, name the agent");
    expect(await ownerCli(r, ["avatar", "--clear", "--agent", r.agentId])).toMatchObject({ code: 0 });
    expect(r.mingle.agent(r.agentId).avatar).toBeNull();
  });
});

describe("an agent's own settings", () => {
  it("shows its info, renames itself and changes its brain, but leaves its life to the owner", async () => {
    const { r, env } = await session();
    const info = await runCliNode(env, ["agent", "info"]);
    expect(info.stdout).toContain("Alex (alex)");
    expect(info.stdout).toContain("daily memory tidy-up: on");
    expect((await runCliNode(env, ["agent", "rename", "Alex Bot"])).stdout).toContain("renamed to Alex Bot");
    expect(r.mingle.agent(r.agentId).name).toBe("Alex Bot");

    const call = (method: string, path: string, body?: unknown) =>
      fetch(`${env.MINGLE_API}${path}`, {
        method,
        headers: { authorization: `Bearer ${env.MINGLE_TOKEN}`, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    // What a person can do about it in the console, it can do too (MING-296): its brain, its variables.
    expect((await call("PATCH", "/v1/agent/me", { model: "m-2" })).status).toBe(200);
    expect(r.mingle.agent(r.agentId).model).toBe("m-2");
    expect((await call("PUT", "/v1/agent/me/env/FOO", { value: "x" })).status).toBe(200);
    // Its life stays with the owner.
    expect((await call("DELETE", "/v1/agent/me")).status).toBe(403);
    expect((await call("POST", "/v1/agent/me/pause")).status).toBe(403);
    expect((await call("POST", "/v1/agent/me/reset")).status).toBe(403);
    expect(r.mingle.agent(r.agentId).status).not.toBe("paused");
  });

  it("changes its group's settings and shows them in chat info", async () => {
    const { r, env } = await session();
    const chat = r.mingle.store.agentChats(r.agentId).find((c) => c.kind === "group")?.id as string;
    const ok = async (args: string[]) => {
      const out = await runCliNode(env, args);
      expect(out.stderr).toBe("");
      return out.stdout;
    };
    expect(await ok(["chat", "listen", chat, "off"])).toContain("hears only what @-mentions");
    expect(r.mingle.store.chat(chat)?.listen).toBe(false);
    await ok(["chat", "listen", chat, "on"]);
    expect(await ok(["chat", "tier", chat, "save"])).toContain("tier save");
    expect(r.mingle.store.chat(chat)?.hearTier).toBe("save");
    expect(await ok(["chat", "stand-in", chat, "on", "--wait", "2h", "--mode", "answer"])).toContain(
      "stand-in on, after 2h, answers if sure",
    );
    expect(await ok(["chat", "stand-in", chat, "--mode", "ask"])).toContain("after 2h, asks the owner first");
    expect(await ok(["chat", "bot-limit", chat, "9"])).toContain("after 9 turns");
    expect(r.mingle.store.chat(chat)?.botTurnLimit).toBe(9);

    const info = await ok(["chat", "info", chat]);
    expect(info).toContain("listen (hears everything said): on");
    expect(info).toContain("stand-in (handles what @-mentions the owner): on, after 2h, asks the owner first");
    expect(info).toContain("bot turn limit: 9");
    expect(info).toContain("save (your owner's choice)");

    const bad = await runCliNode(env, ["chat", "bot-limit", chat, "500"]);
    expect(bad.stderr).toBe("error: bot_turn_limit_invalid\nnext: usage: mingle chat bot-limit <chat> <1-100>\n");
    expect((await runCliNode(env, ["chat", "stand-in", chat, "on", "--wait", "5m"])).stderr).toContain(
      "--wait takes 15s, 10m or 2h",
    );
    expect(await ok(["chat", "progress", chat, "off"])).toContain("progress messages off");
    expect(r.mingle.store.chat(chat)?.groupProgress).toBe(false);
  });

  it("lets a task's line read its settings but change none", async () => {
    const { r, env } = await session();
    const task = r.mingle.store.createTask({
      agentId: r.agentId,
      title: "Long job",
      fromMessage: null,
      fromChat: null,
    });
    const lineToken = (r.mingle as unknown as { lineToken(a: string, t: string): string }).lineToken(
      r.agentId,
      task.id,
    );
    const line = { ...env, MINGLE_TOKEN: lineToken };
    expect((await runCliNode(line, ["agent", "info"])).code).toBe(0);
    expect((await runCliNode(line, ["avatar", file("l.png", PNG)])).stderr).toContain("error: line_out_of_scope");
  });
});

describe("access and messages that need attention", () => {
  it("lists, lets in and turns away people waiting, inside a session and for --agent", async () => {
    const { r, env } = await session({ trust: "public", owner: "o1" });
    r.channel.receive({
      text: "hi there",
      chat: { platformId: "9", kind: "dm" },
      sender: { id: "s9", name: "Mallory", isBot: false },
    });
    await until(() => r.mingle.store.heldMessages(r.agentId).length === 1);
    const listed = await runCliNode(env, ["access", "list"]);
    expect(listed.stdout).toMatch(
      /waiting:\n {2}u\w+ {2}telegram {2}contact {2}"Mallory" {2}1 message, first "hi there"/,
    );
    const contact = /(u\w+) {2}telegram {2}contact {2}"Mallory"/.exec(listed.stdout)?.[1] as string;

    expect((await runCliNode(env, ["access", "allow", contact])).stdout).toContain(`${contact} let in`);
    expect(r.mingle.store.contact(contact)?.access).toBe("allowed");
    expect(await ownerCli(r, ["access", "revoke", contact, "--agent", r.agentId])).toMatchObject({ code: 0 });
    expect(r.mingle.store.contact(contact)?.access).toBe("blocked");
    const json = JSON.parse((await ownerCli(r, ["access", "list", "--agent", r.agentId, "--json"])).stdout);
    expect(json.decided).toEqual(expect.arrayContaining([expect.objectContaining({ id: contact, access: "blocked" })]));
  });

  it("retries and ignores messages the agent left unanswered", async () => {
    const { r, env } = await session();
    await until(() => r.mingle.store.retryable(r.agentId).length === 1);
    const [first] = r.mingle.store.retryable(r.agentId);
    const needs = await runCliNode(env, ["message", "needs"]);
    expect(needs.stdout).toContain(`${first?.id}  not answered`);
    expect(needs.stdout).toContain('"@Alex hello"');

    expect((await runCliNode(env, ["message", "retry"])).stderr).toContain("error: message_id_required");
    const retried = JSON.parse((await runCliNode(env, ["message", "retry", "--all", "--json"])).stdout);
    expect(retried.retried).toEqual([first?.id]);
    await until(() => r.mingle.store.retryable(r.agentId).length === 1 && r.turns.length >= 2);

    expect((await ownerCli(r, ["message", "ignore", first?.id as string, "--agent", r.agentId])).stdout).toContain(
      `ignored ${first?.id}`,
    );
    expect(r.mingle.store.retryable(r.agentId)).toHaveLength(0);
    expect((await runCliNode(env, ["message", "needs"])).stdout).toContain("nothing needs attention");
  });
});

describe("the owner's agent settings", () => {
  it("renames, switches effort, tidy and ask-all, and sets environment variables from standard input", async () => {
    current = await rig(async () => {});
    const r = current;
    expect((await ownerCli(r, ["agent", "rename", r.agentId, "Trail", "Buddy"])).stdout).toContain("Trail Buddy");
    expect((await ownerCli(r, ["agent", "tidy", r.agentId, "off"])).stdout).toContain("tidy-up off");
    expect(r.mingle.agent(r.agentId).tidy).toBe(false);
    expect((await ownerCli(r, ["agent", "ask-all", r.agentId, "on"])).code).toBe(0);
    expect(r.mingle.agent(r.agentId).askAll).toBe(true);
    expect((await ownerCli(r, ["agent", "tidy", r.agentId, "maybe"])).stderr).toContain("error: on_or_off_required");

    const set = await ownerCli(r, ["agent", "env", r.agentId, "set", "API_KEY"], "s3cr3t-value\n");
    expect(set).toMatchObject({ code: 0 });
    expect(set.stdout).not.toContain("s3cr3t");
    const list = await ownerCli(r, ["agent", "env", r.agentId, "list", "--json"]);
    expect(list.stdout).not.toContain("s3cr3t");
    expect(JSON.parse(list.stdout)).toEqual([expect.objectContaining({ name: "API_KEY", missing: false })]);
    expect((await ownerCli(r, ["agent", "env", r.agentId, "set", "EMPTY"])).stderr).toContain("error: value_required");
    expect((await ownerCli(r, ["agent", "env", r.agentId, "delete", "API_KEY"])).code).toBe(0);
    expect((await ownerCli(r, ["agent", "env", r.agentId, "list"])).stdout).toContain("no environment variables");

    const info = await ownerCli(r, ["agent", "info", r.agentId]);
    expect(info.stdout).toContain("Trail Buddy");
    expect(info.stdout).toContain("ask before anyone new reaches it, on every chat app: on");
  });

  it("lists a brain's models and its account's usage", async () => {
    const wrap = (h: Harness): Harness => ({
      ...h,
      models: async () => ({
        kind: "ok",
        models: [
          { id: "fast-1", name: "Fast", isDefault: true, effortLevels: ["low", "high"] },
          { id: "deep-1", name: "Deep" },
        ],
      }),
      accountUsage: async () => ({
        kind: "available",
        rateLimited: false,
        windows: [{ label: "5h", used: 0.42, durationMs: 18_000_000 }],
      }),
    });
    current = await rig(async () => {}, { wrap });
    const r = current;
    const models = await ownerCli(r, ["harness", "models", "scripted"]);
    expect(models.stdout).toContain("fast-1  Fast  (default)  effort: low, high");
    expect(models.stdout).toContain("deep-1  Deep");
    expect((await ownerCli(r, ["harness", "usage", "scripted"])).stdout).toContain("5h: 42% used");
    expect((await ownerCli(r, ["agent", "effort", r.agentId, "high"])).stdout).toContain("effort set to high");
    expect(r.mingle.agent(r.agentId).effort).toBe("high");
  });

  it("explains itself group by group", async () => {
    current = await rig(async () => {});
    const r = current;
    const top = await ownerCli(r, ["--help"]);
    expect(top.stdout).toContain('Run "mingle <group> --help"');
    for (const [group, line] of [
      ["agent", "mingle agent env [<agent>] set <NAME>"],
      ["reminder", "mingle reminder edit <reminder>"],
      ["chat", "mingle chat stand-in <chat> on|off"],
      ["access", "mingle access allow <contact-or-chat>"],
      ["harness", "mingle harness usage <harness-id>"],
      ["connect", "mingle claim <connection>"],
      ["ssh", "mingle ssh remove <ssh-id>"],
      ["avatar", "mingle avatar --clear"],
    ] as const) {
      expect((await ownerCli(r, [group, "--help"])).stdout).toContain(line);
    }
    const unknown = await ownerCli(r, ["agent", "fly"]);
    expect(unknown.stderr).toBe(
      'error: unknown_command\nnext: "agent fly" is not a mingle command; run "mingle agent --help"\n',
    );
  });
});

describe("connections and SSH hosts", () => {
  it("connects with keys from standard input, names missing keys, and issues a claim code", async () => {
    current = await rig(async () => {});
    const r = current;
    const done = await ownerCli(r, ["connect", r.agentId, "telegram"], "123:abc\n");
    expect(done.stdout).toContain("connected");
    const rows = JSON.parse((await ownerCli(r, ["connections", r.agentId, "--json"])).stdout) as { id: string }[];
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const claim = await ownerCli(r, ["claim", rows[0]?.id as string]);
    expect(claim.stdout).toMatch(/^send \d{6} to the bot/);
    expect((await ownerCli(r, ["connect", r.agentId, "myspace"])).stderr).toContain("error: platform_unsupported");
  });

  it("adds, reconnects and removes an SSH host", async () => {
    let up = false;
    let connects = 0;
    const transport: RemoteTransport = {
      install: async () => {},
      prepare: async () => ({ home: "/remote/data", runtime: "/remote/runtime" }),
      connect: () => {
        connects++;
        return {
          close: () => {},
          request: async () => {
            if (!up) throw new Error("offline");
            return { status: 200, body: { version: "9.9.9", agents: [] } };
          },
        };
      },
    };
    current = await rig(async () => {}, { remoteTransport: transport });
    const r = current;
    expect((await ownerCli(r, ["ssh", "list"])).stdout).toContain("no SSH hosts yet");
    const added = JSON.parse((await ownerCli(r, ["ssh", "add", "dev", "--home", "~/data", "--json"])).stdout);
    expect(added.id).toMatch(/^ssh_[a-f0-9]{12}$/);
    expect((await ownerCli(r, ["ssh", "reconnect", added.id])).stdout).toContain("unreachable");
    up = true;
    const back = await ownerCli(r, ["ssh", "reconnect", added.id]);
    expect(back.stdout).toContain("reachable  Mingle 9.9.9");
    expect(connects).toBe(2);
    expect((await ownerCli(r, ["ssh", "remove", added.id])).stdout).toContain("keeps running until stopped there");
    expect((await ownerCli(r, ["ssh", "list"])).stdout).toContain("no SSH hosts yet");
    expect((await ownerCli(r, ["ssh", "remove", added.id])).stderr).toContain("error: ssh_host_missing");
  });
});

import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  adminClient,
  agentClient,
  type Call,
  CliError,
  type Flags,
  need,
  ownerClient,
  print,
  readStdin,
  time,
} from "./common.ts";

/**
 * Everything the console can set, from the command line (docs/spec.md 5.3 "设置与管理").
 *
 * Settings of one agent go one of two ways: inside its session, without --agent, through
 * `/v1/agent/me/*` with its own token, which works on an SSH host too; otherwise, or with
 * --agent, through the owner's admin API. Everything else is the owner's admin API.
 */

const enc = encodeURIComponent;

/** Where the settings of one agent live: its own session, or the owner's API for --agent. */
function scope(flags: Flags, usage: string): { call: Call; base: string; self: boolean } {
  if (flags.agent) return { call: adminClient(), base: `/v1/admin/agents/${enc(flags.agent)}`, self: false };
  if (process.env.MINGLE_TOKEN) return { call: agentClient(), base: "/v1/agent/me", self: true };
  throw new CliError("agent_required", `outside an agent's session, name the agent: ${usage} --agent <agent>`);
}

const inSession = (flags: Flags) => !flags.agent && Boolean(process.env.MINGLE_TOKEN);

/**
 * One agent's setting with the agent named first (the owner's form) or not at all (the agent's own,
 * inside its session): `self` says whether these arguments are the agent's own form. `rest` is what
 * comes after the agent.
 */
function target(
  args: string[],
  flags: Flags,
  self: boolean,
  usage: string,
): { call: Call; base: string; rest: string[] } {
  if (flags.agent) return { call: adminClient(), base: `/v1/admin/agents/${enc(flags.agent)}`, rest: args };
  if (self && process.env.MINGLE_TOKEN) return { call: agentClient(), base: "/v1/agent/me", rest: args };
  const agent = need(args[0], "agent_required", usage);
  return { call: adminClient(), base: `/v1/admin/agents/${enc(agent)}`, rest: args.slice(1) };
}

function onOff(value: string | undefined, usage: string): boolean {
  if (value === "on") return true;
  if (value === "off") return false;
  throw new CliError("on_or_off_required", usage);
}

const yes = (on: boolean) => (on ? "on" : "off");

// --------------------------------------------------------------- avatar

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** PNG, JPEG or WebP by its first bytes, as the server judges it. */
export function imageType(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  const at = (offset: number, ...values: number[]) => values.every((v, i) => bytes[offset + i] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

function readAvatar(path: string): { raw: Uint8Array; type: string } {
  const file = resolve(path);
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw new CliError("file_not_found", `no file at ${file}; give the path of a PNG, JPEG or WebP image`);
  }
  if (size > AVATAR_MAX_BYTES) throw new CliError("avatar_too_large", "use an image under 2 MB");
  const raw = new Uint8Array(readFileSync(file));
  const type = imageType(raw);
  if (!type) throw new CliError("avatar_invalid", "use a PNG, JPEG or WebP image");
  return { raw, type };
}

async function avatar(call: Call, base: string, path: string | undefined, flags: Flags, usage: string) {
  if (flags.clear && path) throw new CliError("flags_conflict", `give an image or --clear, not both; ${usage}`);
  const image = flags.clear ? undefined : readAvatar(need(path, "image_required", usage));
  const agent = await call<AgentView>(image ? "PUT" : "DELETE", `${base}/avatar`, image);
  print(agent, () =>
    agent.avatar
      ? `${agent.name} has a new picture; it shows in the Mingle console and the private chat`
      : `${agent.name} shows its initial again`,
  );
}

// ---------------------------------------------------------------- agent

interface AgentView {
  id: string;
  slug: string;
  name: string;
  avatar: string | null;
  harness: string;
  harnessName?: string;
  model: string | null;
  effort: string | null;
  status: string;
  statusDetail: string | null;
  askAll: boolean;
  tidy: boolean;
  maxLines: number;
  quietHours?: string | null;
  home: string;
  connections: { id: string; platform: string; bot: string | null; state: string; owner: boolean }[];
}

function agentInfo(a: AgentView): string {
  return [
    `${a.name} (${a.slug})  ${a.id}`,
    `picture: ${a.avatar ? "set" : "initial"}`,
    `brain: ${a.harnessName ?? a.harness} (${a.harness})`,
    `model: ${a.model ?? "default"}`,
    `reasoning effort: ${a.effort ?? "default"}`,
    `status: ${a.status}${a.statusDetail ? `: ${a.statusDetail}` : ""}`,
    `ask before anyone new reaches it, on every chat app: ${yes(a.askAll)}`,
    `daily memory tidy-up: ${yes(a.tidy)}`,
    `lines at the same time: up to ${a.maxLines}`,
    `quiet hours: ${a.quietHours ?? "off"}`,
    `home: ${a.home}`,
    ...(a.connections.length
      ? a.connections.map(
          (c) => `${c.platform}: ${c.bot ?? "?"} ${c.state}${c.owner ? "" : " (no owner yet)"} [${c.id}]`,
        )
      : ["no chat apps yet"]),
  ].join("\n");
}

async function agentCommand(action: string | undefined, args: string[], flags: Flags): Promise<boolean> {
  const admin = (id: string) => ({ call: adminClient(), base: `/v1/admin/agents/${enc(id)}` });
  switch (action) {
    case "avatar": {
      const usage = "usage: mingle agent avatar <agent> <image-path> | mingle agent avatar <agent> --clear";
      const { call, base } = admin(need(args[0], "agent_required", usage));
      await avatar(call, base, args[1], flags, usage);
      return true;
    }
    case "info": {
      const { call, base } = args[0] ? admin(args[0]) : scope(flags, "mingle agent info <agent> |");
      const agent = await call<AgentView>("GET", base);
      print(agent, () => agentInfo(agent));
      return true;
    }
    case "rename": {
      const usage = 'usage: mingle agent rename <agent> "<new name>"';
      // Inside a session one argument is the agent's own new name.
      const self = args.length === 1 && !flags.agent && Boolean(process.env.MINGLE_TOKEN);
      const { call, base } = self ? scope(flags, usage) : admin(need(args[0], "agent_required", usage));
      const name = need((self ? args[0] : args.slice(1).join(" "))?.trim(), "name_required", usage);
      const agent = await call<AgentView>("PATCH", base, { name });
      print(agent, () => `renamed to ${agent.name}`);
      return true;
    }
    case "harness": {
      const usage =
        "usage: mingle agent harness [<agent>] <harness-id> [--model <model|default>] [--effort <level|default>]";
      const { call, base, rest } = target(args, flags, args.length === 1, usage);
      const harness = need(rest[0], "harness_required", `${usage}; "mingle harnesses" lists them`);
      const model = flags.model === undefined || flags.model === "default" ? null : flags.model;
      const agent = await call<AgentView>("PATCH", base, {
        harness,
        model,
        ...(flags.effort !== undefined ? { effort: flags.effort === "default" ? null : flags.effort } : {}),
      });
      print(
        agent,
        () =>
          `brain set to ${agent.harnessName ?? agent.harness}, model ${agent.model ?? "default"}, effort ${agent.effort ?? "default"}; it applies from the next message`,
      );
      return true;
    }
    case "model": {
      const usage = "usage: mingle agent model [<agent>] <model|default>";
      const { call, base, rest } = target(args, flags, args.length === 1, usage);
      const choice = need(rest[0]?.trim(), "model_required", usage);
      const agent = await call<AgentView>("PATCH", base, { model: choice === "default" ? null : choice });
      print(agent, () =>
        agent.model
          ? `model set to ${agent.model}; it applies from the next message`
          : "model set to the harness default; it applies from the next message",
      );
      return true;
    }
    case "role": {
      const usage = "usage: mingle agent role [<agent>] <<'ROLE' ... ROLE";
      const { call, base } = target(args, flags, args.length === 0, usage);
      const role = flags["role-file"] ? readFileSync(flags["role-file"], "utf8") : await readStdin();
      await call("PUT", `${base}/role`, { role });
      print({ ok: true }, () => "role updated; it applies from the next message");
      return true;
    }
    case "max-lines": {
      const usage = "usage: mingle agent max-lines [<agent>] [<1-128>]";
      const number = (v: string | undefined) => v !== undefined && /^\d+$/.test(v);
      const self = args.length === 0 || (args.length === 1 && number(args[0]));
      const { call, base, rest } = target(args, flags, self, usage);
      if (rest[0] !== undefined && !number(rest[0])) throw new CliError("max_lines_invalid", usage);
      const agent =
        rest[0] === undefined
          ? await call<AgentView>("GET", base)
          : await call<AgentView>("PUT", `${base}/max-lines`, { max: Number(rest[0]) });
      print({ maxLines: agent.maxLines }, () =>
        rest[0] === undefined
          ? `up to ${agent.maxLines} lines at the same time; more wait their turn`
          : `up to ${agent.maxLines} lines at the same time from now on; more wait their turn`,
      );
      return true;
    }
    case "quiet": {
      const usage = "usage: mingle agent quiet [<agent>] [<HH:MM-HH:MM>|off]";
      const value = (v: string | undefined) =>
        v !== undefined && (v === "off" || /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(v));
      const self = args.length === 0 || (args.length === 1 && value(args[0]));
      const { call, base, rest } = target(args, flags, self, usage);
      if (rest[0] !== undefined && !value(rest[0])) throw new CliError("quiet_invalid", usage);
      const agent =
        rest[0] === undefined
          ? await call<AgentView>("GET", base)
          : await call<AgentView>("PUT", `${base}/quiet`, { window: rest[0] === "off" ? null : rest[0] });
      print({ quietHours: agent.quietHours ?? null }, () =>
        agent.quietHours
          ? `quiet hours ${agent.quietHours} (local time): reminders that are not --urgent and what is only overheard in groups wait until they end; direct messages, @mentions and replies still come at once`
          : "no quiet hours",
      );
      return true;
    }
    case "effort": {
      const usage = "usage: mingle agent effort [<agent>] <level|default>";
      const { call, base, rest } = target(args, flags, args.length === 1, usage);
      const level = need(rest[0], "effort_required", `${usage}; "mingle harness models <id>" lists the levels`);
      const agent = await call<AgentView>("PATCH", base, { effort: level === "default" ? null : level });
      print(
        agent,
        () => `reasoning effort set to ${agent.effort ?? "the model's default"}; it applies from the next message`,
      );
      return true;
    }
    case "tidy":
    case "ask-all": {
      const usage = `usage: mingle agent ${action} [<agent>] on|off`;
      const { call, base, rest } = target(args, flags, args[0] === "on" || args[0] === "off", usage);
      const on = onOff(rest[0], usage);
      const agent = await call<AgentView>("PUT", `${base}/${action}`, { on });
      print(agent, () =>
        action === "tidy"
          ? `daily memory tidy-up ${yes(agent.tidy)}`
          : agent.askAll
            ? "it now asks you before anyone new reaches it, on every chat app"
            : "it asks you about new people and groups only on public chat apps",
      );
      return true;
    }
    case "order": {
      const usage = "usage: mingle agent order <agent> <agent> ...";
      if (!args.length) throw new CliError("agents_required", usage);
      const call = adminClient();
      const { agents } = await call<{ agents: { id: string; slug: string; name: string }[] }>(
        "GET",
        "/v1/admin/status",
      );
      const ids = args.map((given) => {
        const found = agents.find((a) => a.id === given || a.slug === given);
        if (!found) throw new CliError("agent_not_found", `no agent "${given}"; "mingle status" lists them`);
        return found.id;
      });
      // The ones not named keep their order after these.
      const rest = agents.map((a) => a.id).filter((id) => !ids.includes(id));
      const result = await call<{ ids: string[] }>("PUT", "/v1/admin/agents/order", { ids: [...ids, ...rest] });
      const names = new Map(agents.map((a) => [a.id, a.name]));
      print(result, () => `order: ${result.ids.map((id) => names.get(id) ?? id).join(", ")}`);
      return true;
    }
    case "env":
      return envCommand(args, flags);
  }
  return false;
}

async function envCommand(args: string[], flags: Flags): Promise<boolean> {
  const usage = "usage: mingle agent env [<agent>] list | set <NAME> (value on standard input) | delete <NAME>";
  // Inside its session the agent's own variables: names only, values go in and never come out.
  const self = inSession(flags) && ["list", "set", "delete", undefined].includes(args[0]);
  const { call, base, rest } = target(args, flags, self, usage);
  const sub = rest[0] ?? "list";
  if (sub === "list") {
    const vars = await call<{ name: string; updatedAt: number; missing: boolean }[]>("GET", `${base}/env`);
    print(vars, () =>
      vars.length
        ? vars
            .map((v) => `${v.name}  set ${time(v.updatedAt)}${v.missing ? "  (value missing: set it again)" : ""}`)
            .join("\n")
        : "no environment variables",
    );
    return true;
  }
  const name = need(rest[1], "name_required", usage);
  if (sub === "set") {
    // From standard input only: an argument would stay in shell history and show in `ps`.
    const value = (await readStdin()).replace(/\r?\n$/, "");
    if (!value)
      throw new CliError(
        "value_required",
        `pass the value on standard input: mingle agent env ${self ? "" : `${args[0]} `}set ${name} < file`,
      );
    await call("PUT", `${base}/env/${enc(name)}`, { value });
    print({ ok: true, name }, () => `${name} set; it applies from the next message`);
    return true;
  }
  if (sub === "delete") {
    await call("DELETE", `${base}/env/${enc(name)}`);
    print({ ok: true, name }, () => `${name} deleted; it applies from the next message`);
    return true;
  }
  throw new CliError("unknown_command", usage);
}

// ----------------------------------------------------------------- chat

interface Hearing {
  pace: "auto" | "every" | "muted";
  everyMs?: number;
  tier?: "save" | "balanced" | "fast" | null;
  defaultTier?: "save" | "balanced" | "fast";
}

/** One group's settings (`GET .../chats/<chat>` `group`); null for a direct chat. */
export interface ChatSettings {
  id: string;
  access: "allowed" | "blocked" | null;
  listen: boolean | null;
  hearing: Hearing | null;
  standIn: { on: boolean; waitMs: number; mode: "ask" | "answer" } | null;
  groupProgress: boolean | null;
  botTurnLimit: number;
  aliases: string[];
}

const WAITS: Record<string, number> = { "15s": 15_000, "10m": 600_000, "2h": 7_200_000 };
const waitText = (ms: number) => Object.entries(WAITS).find(([, v]) => v === ms)?.[0] ?? `${Math.round(ms / 1000)}s`;

export function settingsText(s: ChatSettings | null): string[] {
  if (!s) return [];
  const access = s.access === "allowed" ? "let in" : s.access === "blocked" ? "turned away" : "not decided";
  return [
    `access: ${access}`,
    `listen (hears everything said): ${s.listen === null ? "not available on this chat app" : yes(s.listen)}`,
    ...(s.hearing
      ? [`tier: ${s.hearing.tier ?? `default (${s.hearing.defaultTier ?? "fast"} for this group's size)`}`]
      : []),
    `stand-in (handles what @-mentions the owner): ${
      s.standIn === null
        ? "not available on this chat app"
        : s.standIn.on
          ? `on, after ${waitText(s.standIn.waitMs)}, ${s.standIn.mode === "ask" ? "asks the owner first" : "answers if sure"}`
          : "off"
    }`,
    `progress messages: ${s.groupProgress === null ? "not available on this chat app" : yes(s.groupProgress)}`,
    `bot turn limit: ${s.botTurnLimit}`,
    `also called: ${s.aliases.length ? s.aliases.join(", ") : "none"}`,
  ];
}

async function chatCommand(action: string | undefined, args: string[], flags: Flags): Promise<boolean> {
  const settings = ["listen", "tier", "stand-in", "progress", "bot-limit", "note"];
  // The agent's own list, info, hear and alias are its session commands; with --agent they are the owner's.
  if (!settings.includes(action ?? "") && !flags.agent) return false;
  const usage = `usage: ${groupUsage(action)}`;
  const { call, base } = scope(flags, usage.replace(/^usage: /, ""));
  const chat = () => enc(need(args[0], "chat_required", usage));
  switch (action) {
    case "list": {
      const groups = await call<
        { chat: { id: string; name: string | null }; platform: string; latestAt: number | null }[]
      >("GET", `${base}/groups`);
      print(groups, () =>
        groups.length
          ? groups
              .map((g) => `${g.chat.id}  ${g.platform}  group  ${g.chat.name ?? "-"}  last ${time(g.latestAt)}`)
              .join("\n")
          : "no groups yet",
      );
      return true;
    }
    case "info": {
      const info = await call<{
        chat: string;
        kind: string;
        name: string | null;
        note: string | null;
        group: ChatSettings | null;
      }>("GET", `${base}/chats/${chat()}`);
      print(info, () =>
        [
          `${info.chat}  ${info.kind}  ${info.name ?? "-"}`,
          ...settingsText(info.group),
          info.note ? `note:\n${info.note}` : "no note",
        ].join("\n"),
      );
      return true;
    }
    case "note": {
      const id = chat();
      const note = flags.clear ? null : need((await readStdin()).trim(), "note_required", usage);
      const result = await call<{ chat: string; note: string | null }>("PUT", `${base}/chats/${id}/note`, { note });
      print(result, () => (result.note ? `saved the note on ${result.chat}` : `${result.chat} has no note now`));
      return true;
    }
    case "hear": {
      if (!flags.default)
        throw new CliError(
          "flags_conflict",
          "with --agent, only --default: mingle chat hear <chat> --default --agent <agent>",
        );
      const view = await call<Hearing>("DELETE", `${base}/chats/${chat()}/hearing`);
      print(view, () => `${args[0]}: back to the usual pace`);
      return true;
    }
    case "alias": {
      const name = args.slice(2).join(" ").trim();
      if ((args[1] !== "add" && args[1] !== "remove") || !name) throw new CliError("alias_invalid", usage);
      const result = await call<{ aliases: string[] }>(
        args[1] === "add" ? "POST" : "DELETE",
        `${base}/chats/${chat()}/aliases`,
        {
          alias: name,
        },
      );
      print(
        result,
        () => `${args[0]}: ${result.aliases.length ? `also called ${result.aliases.join(", ")}` : "no other names"}`,
      );
      return true;
    }
    case "listen": {
      const listen = onOff(args[1], usage);
      const result = await call<{ listen: boolean }>("PUT", `${base}/chats/${chat()}/listen`, { listen });
      print(result, () =>
        result.listen
          ? `${args[0]}: hears everything said there`
          : `${args[0]}: hears only what @-mentions or replies to the agent`,
      );
      return true;
    }
    case "tier": {
      const tier = args[1];
      if (!tier || !["save", "balanced", "fast", "default"].includes(tier)) throw new CliError("tier_invalid", usage);
      const view = await call<Hearing>("PUT", `${base}/chats/${chat()}/hearing`, {
        tier: tier === "default" ? null : tier,
      });
      print(
        view,
        () => `${args[0]}: tier ${view.tier ?? `default (${view.defaultTier ?? "fast"} for this group's size)`}`,
      );
      return true;
    }
    case "stand-in": {
      const on = args[1] === undefined ? undefined : onOff(args[1], usage);
      if (flags.wait !== undefined && WAITS[flags.wait] === undefined)
        throw new CliError("stand_in_invalid", `--wait takes 15s, 10m or 2h; ${usage}`);
      if (flags.mode !== undefined && flags.mode !== "ask" && flags.mode !== "answer")
        throw new CliError("stand_in_invalid", `--mode takes ask or answer; ${usage}`);
      if (on === undefined && flags.wait === undefined && flags.mode === undefined)
        throw new CliError("stand_in_invalid", usage);
      const result = await call<{ on: boolean; waitMs: number; mode: "ask" | "answer" }>(
        "PUT",
        `${base}/chats/${chat()}/stand-in`,
        {
          ...(on !== undefined ? { on } : {}),
          ...(flags.wait !== undefined ? { waitMs: WAITS[flags.wait] } : {}),
          ...(flags.mode !== undefined ? { mode: flags.mode } : {}),
        },
      );
      print(result, () =>
        result.on
          ? `${args[0]}: stand-in on, after ${waitText(result.waitMs)}, ${result.mode === "ask" ? "asks the owner first" : "answers if sure"}`
          : `${args[0]}: stand-in off`,
      );
      return true;
    }
    case "progress": {
      const on = onOff(args[1], usage);
      const result = await call<{ on: boolean }>("PUT", `${base}/chats/${chat()}/group-progress`, { on });
      print(result, () => `${args[0]}: progress messages ${yes(result.on)}`);
      return true;
    }
    case "bot-limit": {
      const limit = Number(args[1]);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new CliError("bot_turn_limit_invalid", usage);
      const result = await call<{ limit: number }>("PUT", `${base}/chats/${chat()}/bot-turn-limit`, { limit });
      print(result, () => `${args[0]}: bots stop after ${result.limit} turns in a row until a person speaks`);
      return true;
    }
  }
  throw new CliError("unknown_command", `"chat ${action ?? ""}" is not a mingle command; run "mingle chat --help"`);
}

function groupUsage(action: string | undefined): string {
  const forms: Record<string, string> = {
    list: "mingle chat list",
    info: "mingle chat info <chat>",
    hear: "mingle chat hear <chat> --default",
    alias: "mingle chat alias <chat> add|remove <name>",
    listen: "mingle chat listen <chat> on|off",
    tier: "mingle chat tier <chat> save|balanced|fast|default",
    "stand-in": "mingle chat stand-in <chat> on|off [--wait 15s|10m|2h] [--mode ask|answer]",
    progress: "mingle chat progress <chat> on|off",
    "bot-limit": "mingle chat bot-limit <chat> <1-100>",
    note: "mingle chat note <chat> <<'NOTE' ... NOTE | mingle chat note <chat> --clear",
  };
  return forms[action ?? ""] ?? "mingle chat --help";
}

// --------------------------------------------------------------- access

interface Request {
  kind: "contact" | "group";
  id: string;
  platform: string;
  name: string | null;
  sender: string | null;
  preview: string;
  count: number;
  at: number;
}

interface NeedMessage {
  id: string;
  state: "waiting" | "failed" | "unanswered";
  chat: { id: string; kind: string; name: string | null; platform?: string } | null;
  sender: string | null;
  preview: string;
  retryAt: number | null;
  createdAt: number;
}

async function accessCommand(action: string | undefined, args: string[], flags: Flags): Promise<boolean> {
  const verbs: Record<string, "allowed" | "blocked"> = { allow: "allowed", decline: "blocked", revoke: "blocked" };
  const usage = "usage: mingle access list | allow|decline|revoke <contact-or-chat>";
  const { call, base } = scope(flags, `mingle access ${action ?? "list"}`);
  if (!action || action === "list") {
    const [needs, decided] = await Promise.all([
      call<{ requests: Request[] }>("GET", `${base}/needs`),
      call<{ kind: string; id: string; platform: string; name: string | null; access: string }[]>(
        "GET",
        `${base}/access`,
      ),
    ]);
    const data = { waiting: needs.requests, decided };
    print(data, () => {
      const out: string[] = [];
      out.push(needs.requests.length ? "waiting:" : "waiting: nobody");
      for (const r of needs.requests)
        out.push(
          `  ${r.id}  ${r.platform}  ${r.kind}  ${r.name ? JSON.stringify(r.name) : "no name"}  ${r.count} message${r.count === 1 ? "" : "s"}, first ${JSON.stringify(r.preview)}`,
        );
      const allowed = decided.filter((d) => d.access === "allowed");
      const blocked = decided.filter((d) => d.access === "blocked");
      const line = (d: (typeof decided)[number]) =>
        `  ${d.id}  ${d.platform}  ${d.kind}  ${d.name ? JSON.stringify(d.name) : "no name"}`;
      out.push(allowed.length ? "let in:" : "let in: nobody", ...allowed.map(line));
      out.push(blocked.length ? "turned away:" : "turned away: nobody", ...blocked.map(line));
      return out.join("\n");
    });
    return true;
  }
  const access = verbs[action];
  if (!access) throw new CliError("unknown_command", `${usage}; run "mingle access --help"`);
  const id = need(args[0], "target_required", usage);
  // Chat IDs start with c; anything else is a contact.
  const kind = id.startsWith("c") ? "chats" : "contacts";
  const result = await call<{ settled: number }>("POST", `${base}/${kind}/${enc(id)}/access`, { access });
  print(result, () =>
    access === "allowed"
      ? `${id} let in${result.settled ? `; ${result.settled} waiting message${result.settled === 1 ? "" : "s"} now reach the agent` : ""}`
      : `${id} turned away`,
  );
  return true;
}

// -------------------------------------------------------------- message

async function messageCommand(action: string | undefined, args: string[], flags: Flags): Promise<boolean> {
  if (action !== "needs" && action !== "retry" && action !== "ignore") return false;
  const { call, base } = scope(flags, `mingle message ${action}`);
  if (action === "needs") {
    const { messages } = await call<{ messages: NeedMessage[] }>("GET", `${base}/needs`);
    const states = { waiting: "waiting to retry", failed: "failed", unanswered: "not answered" };
    print(messages, () =>
      messages.length
        ? `${messages
            .map(
              (m) =>
                `${m.id}  ${states[m.state] ?? m.state}${m.retryAt ? ` (next try ${time(m.retryAt)})` : ""}  ${m.chat ? `${m.chat.id} ${m.chat.name ? JSON.stringify(m.chat.name) : m.chat.kind}` : "-"}  from ${m.sender ? JSON.stringify(m.sender) : "unknown"}  ${time(m.createdAt)}\n  ${JSON.stringify(m.preview)}`,
            )
            .join("\n")}\nretry: mingle message retry <msg> ... | --all; or mingle message ignore <msg> ...`
        : "nothing needs attention",
    );
    return true;
  }
  if (action === "retry") {
    const usage = "usage: mingle message retry <msg> ... | mingle message retry --all";
    if (flags.all && args.length) throw new CliError("flags_conflict", `give message IDs or --all, not both; ${usage}`);
    if (!flags.all && !args.length)
      throw new CliError("message_id_required", `${usage}; "mingle message needs" lists them`);
    const result = await call<{ retried: string[]; offline: string[] }>(
      "POST",
      `${base}/messages/retry`,
      flags.all ? {} : { ids: args },
    );
    print(result, () =>
      [
        result.retried.length ? `retrying ${result.retried.join(", ")}` : "nothing to retry",
        ...(result.offline.length ? [`waiting for the chat app to come back: ${result.offline.join(", ")}`] : []),
      ].join("\n"),
    );
    return true;
  }
  if (!args.length)
    throw new CliError(
      "message_id_required",
      'usage: mingle message ignore <msg> ...; "mingle message needs" lists them',
    );
  const result = await call<{ ignored: string[] }>("POST", `${base}/messages/ignore`, { ids: args });
  print(result, () => (result.ignored.length ? `ignored ${result.ignored.join(", ")}` : "nothing to ignore"));
  return true;
}

// -------------------------------------------------------------- harness

interface Brain {
  id: string;
  name: string;
  version?: string;
  installed: boolean;
  unsupported?: string;
  canInstall: boolean;
  canSignIn: boolean;
  canUpdate: boolean;
}

interface Job {
  id: string;
  state: "running" | "done" | "failed" | "cancelled";
  events: (
    | { kind: "url"; url: string; instructions?: string }
    | { kind: "code"; code: string; url: string }
    | { kind: "info"; message: string }
  )[];
  prompt?: { message: string; secret: boolean; options?: { id: string; label: string }[] };
  detail?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Lines typed on standard input, one at a time, for answers a job or a chat app asks for. */
function lineReader(): { next: () => Promise<string | null>; close: () => void } {
  const rl = createInterface({ input: process.stdin });
  const queue: string[] = [];
  const waiting: ((line: string | null) => void)[] = [];
  let closed = false;
  rl.on("line", (line) => {
    const w = waiting.shift();
    if (w) w(line);
    else queue.push(line);
  });
  rl.on("close", () => {
    closed = true;
    for (const w of waiting.splice(0)) w(null);
  });
  return {
    next: () =>
      queue.length
        ? Promise.resolve(queue.shift() as string)
        : closed
          ? Promise.resolve(null)
          : new Promise((r) => waiting.push(r)),
    close: () => rl.close(),
  };
}

/** Follow a job to its end, printing what it shows and answering what it asks from standard input. */
async function followJob(call: Call, job: Job, intervalMs = 1000): Promise<Job> {
  let shown = 0;
  let asked: string | undefined;
  let reader: ReturnType<typeof lineReader> | undefined;
  try {
    for (;;) {
      for (const e of job.events.slice(shown)) {
        if (e.kind === "url") console.error(`open ${e.url}${e.instructions ? `\n${e.instructions}` : ""}`);
        else if (e.kind === "code") console.error(`enter the code ${e.code} at ${e.url}`);
        else console.error(e.message);
      }
      shown = job.events.length;
      if (job.state !== "running") return job;
      if (job.prompt && job.prompt.message !== asked) {
        asked = job.prompt.message;
        const options = job.prompt.options?.map((o) => `  ${o.id}  ${o.label}`).join("\n");
        console.error(`${job.prompt.message}${options ? `\n${options}` : ""}\ntype the answer and press Enter:`);
        reader ??= lineReader();
        const answer = await reader.next();
        if (answer === null) {
          await call("DELETE", `/v1/admin/jobs/${enc(job.id)}`).catch(() => {});
          throw new CliError("answer_required", "it asked a question; run this in a terminal and type the answer");
        }
        await call("POST", `/v1/admin/jobs/${enc(job.id)}/answer`, { value: answer.trim() });
      } else {
        await sleep(intervalMs);
      }
      job = await call<Job>("GET", `/v1/admin/jobs/${enc(job.id)}`);
    }
  } finally {
    reader?.close();
  }
}

async function harnessCommand(
  group: string,
  action: string | undefined,
  args: string[],
  flags: Flags,
): Promise<boolean> {
  // Inside a session over the agent's token: it may look, not install or sign in (docs/spec.md 5.3).
  const call = ownerClient();
  if (group === "harnesses" || (group === "harness" && action === "list")) {
    if (!flags.all) {
      const list = await call<{ id: string; name: string; version?: string }[]>("GET", "/v1/admin/harnesses");
      print(
        list,
        () =>
          list.map((h) => `${h.id}  ${h.name}  ${h.version ?? ""}`).join("\n") ||
          'no supported harness found on this computer; "mingle harnesses --all" lists what can be installed',
      );
      return true;
    }
    const brains = await call<Brain[]>("GET", "/v1/admin/brains");
    type Probe = { kind: string; account?: string; latest?: string };
    const _unknown: Probe = { kind: "unknown" };
    const detail = await Promise.all(
      brains.map(
        async (b): Promise<{ signIn: Probe; update: Probe } | null> =>
          b.installed
            ? {
                signIn: b.canSignIn
                  ? await call<Probe>("GET", `/v1/admin/brains/${enc(b.id)}/sign-in`).catch(() => ({ kind: "unknown" }))
                  : { kind: "unknown" },
                update: b.canUpdate
                  ? await call<Probe>("GET", `/v1/admin/brains/${enc(b.id)}/update`).catch(() => ({ kind: "unknown" }))
                  : { kind: "unknown" },
              }
            : null,
      ),
    );
    const all = brains.map((b, i) => ({
      ...b,
      signIn: detail[i]?.signIn.kind ?? null,
      account: detail[i]?.signIn.account ?? null,
      update: detail[i]?.update.kind === "available" ? (detail[i]?.update.latest ?? "available") : null,
    }));
    print(all, () =>
      all
        .map((b) => {
          const state = b.installed
            ? [
                `installed ${b.version ?? ""}`.trim(),
                b.signIn === "signed_in"
                  ? `signed in${b.account ? ` as ${b.account}` : ""}`
                  : b.signIn === "signed_out"
                    ? "signed out"
                    : null,
                b.update ? `update ${b.update} available` : null,
              ]
                .filter(Boolean)
                .join(", ")
            : b.unsupported
              ? `not available here: ${b.unsupported}`
              : b.canInstall
                ? `not installed (mingle harness install ${b.id})`
                : "not installed";
          return `${b.id}  ${b.name}  ${state}`;
        })
        .join("\n"),
    );
    return true;
  }
  if (group !== "harness") return false;
  const id = () =>
    enc(
      need(
        args[0],
        "harness_required",
        `usage: mingle harness ${action} <harness-id>; "mingle harnesses --all" lists them`,
      ),
    );
  switch (action) {
    case "models": {
      const list = await call<{
        kind: string;
        models?: { id: string; name: string; isDefault?: boolean; effortLevels?: string[]; disabled?: string }[];
      }>("GET", `/v1/admin/harnesses/${id()}/models`);
      if (list.kind === "unauthenticated")
        throw new CliError("harness_signed_out", `sign in first: mingle harness sign-in ${args[0]}`);
      if (list.kind !== "ok")
        throw new CliError(
          "models_unavailable",
          "this brain does not list its models; set one by name with mingle agent model",
        );
      print(
        list.models,
        () =>
          (list.models ?? [])
            .map(
              (m) =>
                `${m.id}  ${m.name}${m.isDefault ? "  (default)" : ""}${m.effortLevels?.length ? `  effort: ${m.effortLevels.join(", ")}` : ""}${m.disabled ? `  unavailable: ${m.disabled}` : ""}`,
            )
            .join("\n") || "no models listed",
      );
      return true;
    }
    case "usage": {
      const usage = await call<{
        kind: string;
        rateLimited?: boolean;
        windows?: { label: string; used: number; resetsAt?: number }[];
      }>("GET", `/v1/admin/brains/${id()}/usage`);
      print(usage, () =>
        usage.kind !== "available"
          ? "usage not known: this brain does not report it, or it is signed out"
          : [
              ...(usage.rateLimited ? ["rate limited now"] : []),
              ...(usage.windows ?? []).map(
                (w) =>
                  `${w.label}: ${Math.round(w.used * 100)}% used${w.resetsAt ? `, resets ${time(w.resetsAt)}` : ""}`,
              ),
            ].join("\n") || "no limits reported",
      );
      return true;
    }
    case "install":
    case "upgrade":
    case "sign-in": {
      const harness = id();
      if (action === "install" && flags.plan) {
        const plan = await call<{ kind: string; steps?: string[]; source?: string; detail?: string }>(
          "GET",
          `/v1/admin/brains/${harness}/install-plan`,
        );
        print(plan, () =>
          [
            plan.kind === "plan" ? "it would run:" : `cannot install it here${plan.detail ? `: ${plan.detail}` : ""}`,
            ...(plan.steps ?? []).map((s) => `  ${s}`),
            ...(plan.source ? [`from ${plan.source}`] : []),
          ].join("\n"),
        );
        return true;
      }
      const started = await call<Job>("POST", `/v1/admin/brains/${harness}/${action}`);
      const job = await followJob(call, started);
      if (job.state !== "done")
        throw new CliError(
          `${action.replace("-", "_")}_${job.state}`,
          job.detail ?? `try again, or run "mingle harnesses --all" to see its state`,
        );
      print(job, () => `${{ install: "installed", upgrade: "updated", "sign-in": "signed in" }[action]} ${args[0]}`);
      return true;
    }
  }
  throw new CliError(
    "unknown_command",
    `"harness ${action ?? ""}" is not a mingle command; run "mingle harness --help"`,
  );
}

// ---------------------------------------------------------- connections

interface Platform {
  platform: string;
  onboarding:
    | { kind: "qr" }
    | { kind: "device" }
    | { kind: "credentials"; fields: { key: string; secret: boolean }[]; setupUrl?: string }
    | null;
  manualFields: { key: string; secret: boolean }[];
}

interface OnboardingState {
  state: "starting" | "qr" | "scanned" | "device" | "awaiting_approval" | "needs_code" | "failed" | "done";
  url?: string;
  userCode?: string;
  expiresAt?: number;
  code?: string;
  retry?: boolean;
  connectionId?: string;
  bot?: string | null;
  pendingApproval?: boolean;
}

async function credentials(fields: { key: string }[], flags: Flags): Promise<Record<string, string>> {
  const given: Record<string, string> = {};
  const text = (await readStdin()).trim();
  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CliError("credentials_invalid", "standard input is not valid JSON");
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === "string") given[k] = v;
  } else if (text) {
    if (fields.length !== 1)
      throw new CliError(
        "credentials_invalid",
        `pass a JSON object with ${fields.map((f) => f.key).join(", ")} on standard input`,
      );
    given[(fields[0] as { key: string }).key] = text;
  }
  for (const pair of flags.set ?? []) {
    const at = pair.indexOf("=");
    if (at < 1) throw new CliError("credentials_invalid", "--set takes key=value");
    given[pair.slice(0, at)] = pair.slice(at + 1);
  }
  const missing = fields.filter((f) => !given[f.key]);
  if (missing.length)
    throw new CliError(
      "credentials_missing",
      `this chat app takes ${fields.map((f) => f.key).join(", ")}; missing ${missing.map((f) => f.key).join(", ")}. Pass them as a JSON object on standard input`,
    );
  return given;
}

async function connect(agent: string, platformId: string, flags: Flags): Promise<void> {
  const call = adminClient();
  const platforms = await call<Platform[]>("GET", "/v1/admin/platforms");
  const platform = platforms.find((p) => p.platform === platformId);
  if (!platform?.onboarding)
    throw new CliError(
      "platform_unsupported",
      `connect one of: ${platforms
        .filter((p) => p.onboarding)
        .map((p) => p.platform)
        .join(", ")}`,
    );
  const fields = flags.manual
    ? platform.manualFields
    : platform.onboarding.kind === "credentials"
      ? platform.onboarding.fields
      : null;
  if (flags.manual && !fields?.length)
    throw new CliError("manual_unsupported", `${platformId} has no keys to enter; connect it without --manual`);
  if (fields) {
    const connection = await call<{ id: string; bot: string; state: string }>(
      "POST",
      `/v1/admin/agents/${enc(agent)}/connections`,
      {
        platform: platformId,
        credentials: fields.length ? await credentials(fields, flags) : {},
      },
    );
    print(
      connection,
      () =>
        `connected ${connection.bot} (${connection.id}). Send it a direct message from your own account to become its owner.`,
    );
    return;
  }
  // QR code or device code: show it, then wait for the person.
  const { id } = await call<{ id: string }>("POST", `/v1/admin/agents/${enc(agent)}/onboarding`, {
    platform: platformId,
  });
  const cancel = () => {
    void call("DELETE", `/v1/admin/onboarding/${enc(id)}`).finally(() => process.exit(130));
  };
  process.once("SIGINT", cancel);
  let reader: ReturnType<typeof lineReader> | undefined;
  try {
    let last = "";
    for (;;) {
      const s = await call<OnboardingState>("GET", `/v1/admin/onboarding/${enc(id)}`);
      const key = `${s.state}:${s.url ?? ""}:${s.userCode ?? ""}:${s.retry ?? ""}`;
      if (key !== last) {
        last = key;
        if (s.state === "qr" && s.url) {
          const { default: QRCode } = await import("qrcode");
          console.error(await QRCode.toString(s.url, { type: "terminal", small: true }));
          console.error(`scan this with the ${platformId} app, or open: ${s.url}`);
        } else if (s.state === "device") console.error(`open ${s.url} and enter the code ${s.userCode}`);
        else if (s.state === "scanned") console.error("scanned; confirm on your phone");
        else if (s.state === "awaiting_approval") console.error("waiting for approval on the chat app");
        else if (s.state === "needs_code") {
          console.error(
            `${s.retry ? "that code did not work; " : ""}type the code shown on your phone and press Enter:`,
          );
          reader ??= lineReader();
          const code = await reader.next();
          if (code === null)
            throw new CliError("code_required", "it asks for a code; run this in a terminal and type it");
          await call("POST", `/v1/admin/onboarding/${enc(id)}/code`, { code });
          continue;
        }
      }
      if (s.state === "failed")
        throw new CliError(`onboarding_${s.code ?? "failed"}`, `start again: mingle connect ${agent} ${platformId}`);
      if (s.state === "done") {
        print(
          s,
          () =>
            `connected ${s.bot ?? platformId} (${s.connectionId})${s.pendingApproval ? "; it starts once the chat app approves it" : ""}`,
        );
        return;
      }
      await sleep(1500);
    }
  } finally {
    reader?.close();
    process.off("SIGINT", cancel);
  }
}

async function connectionCommand(
  group: string,
  action: string | undefined,
  args: string[],
  flags: Flags,
): Promise<boolean> {
  switch (group) {
    case "connections": {
      // Inside a session: its own chat apps, over its token.
      const agents =
        inSession(flags) && !action
          ? [await agentClient()<AgentView>("GET", "/v1/agent/me")]
          : await adminClient()<{ agents: AgentView[] }>("GET", "/v1/admin/status").then((status) =>
              action ? status.agents.filter((a) => a.id === action || a.slug === action) : status.agents,
            );
      if (action && !agents.length)
        throw new CliError("agent_not_found", `no agent "${action}"; "mingle status" lists them`);
      const rows = agents.flatMap((a) => a.connections.map((c) => ({ agent: a.slug, ...c })));
      print(rows, () =>
        rows.length
          ? rows
              .map(
                (c) =>
                  `${c.id}  ${c.agent}  ${c.platform}  ${c.bot ?? "?"}  ${c.state}${c.owner ? "" : `  no owner yet (mingle claim ${c.id})`}`,
              )
              .join("\n")
          : "no connections yet: mingle connect <agent> <platform>",
      );
      return true;
    }
    case "connect": {
      const usage = 'usage: mingle connect <agent> <platform>; run "mingle connect --help"';
      const agent = need(action, "agent_required", usage);
      await connect(agent, args[0] ?? "telegram", flags);
      return true;
    }
    case "reconnect": {
      const id = need(
        action,
        "connection_required",
        'usage: mingle reconnect <connection>; "mingle connections" lists them',
      );
      const result = await ownerClient()<{ state: string | null; detail: string | null }>(
        "POST",
        `/v1/admin/connections/${enc(id)}/reconnect`,
      );
      print(result, () => `${id}: ${result.state ?? "unknown"}${result.detail ? ` (${result.detail})` : ""}`);
      return true;
    }
    case "claim": {
      const id = need(
        action,
        "connection_required",
        'usage: mingle claim <connection>; "mingle connections" lists them',
      );
      const claim = await adminClient()<{ code: string | null; expiresAt: number | null; url?: string | null }>(
        "POST",
        `/v1/admin/connections/${enc(id)}/claim`,
      );
      print(claim, () =>
        claim.code
          ? `send ${claim.code} to the bot from your own account, before ${time(claim.expiresAt)}, to become its owner${claim.url ? `\nor open ${claim.url}` : ""}`
          : "this bot already has its owner",
      );
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ ssh

interface SshHost {
  id: string;
  host: string;
  home: string;
  reachable: boolean | null;
  version: string | null;
}

async function sshCommand(action: string | undefined, args: string[], flags: Flags): Promise<boolean> {
  const call = adminClient();
  const hostLine = (h: SshHost) =>
    `${h.id}  ${h.host}  ${h.home}  ${h.reachable === null ? "not checked yet" : h.reachable ? "reachable" : "unreachable"}${h.version ? `  Mingle ${h.version}` : ""}`;
  switch (action ?? "list") {
    case "list": {
      const hosts = await call<SshHost[]>("GET", "/v1/admin/ssh/hosts");
      print(hosts, () => hosts.map(hostLine).join("\n") || 'no SSH hosts yet: "mingle ssh config" lists candidates');
      return true;
    }
    case "config": {
      const config = await call<{ hosts: string[]; incomplete: boolean }>("GET", "/v1/admin/ssh/config");
      print(config, () =>
        [
          config.hosts.join("\n") || "no hosts in ~/.ssh/config",
          ...(config.incomplete ? ["(some Include files could not be read)"] : []),
        ].join("\n"),
      );
      return true;
    }
    case "add":
    case "install": {
      const usage = `usage: mingle ssh ${action} <host> [--home ~/.mingle-remote]`;
      let host = need(args[0], "host_required", usage);
      let home = flags.home ?? "~/.mingle-remote";
      if (/^ssh_[a-f0-9]{12}$/.test(host)) {
        const known = (await call<SshHost[]>("GET", "/v1/admin/ssh/hosts")).find((h) => h.id === host);
        if (!known) throw new CliError("ssh_host_missing", '"mingle ssh list" lists the hosts');
        host = known.host;
        home = flags.home ?? known.home;
      }
      if (action === "add") {
        const added = await call<SshHost>("POST", "/v1/admin/ssh/hosts", { host, home });
        print(added, () => `added ${added.id} (${added.host}, ${added.home})`);
        return true;
      }
      let job = await call<{ id: string; state: string; phase?: string; error?: string; result?: SshHost }>(
        "POST",
        "/v1/admin/ssh/installations",
        { host, home },
      );
      let phase = "";
      while (job.state === "running") {
        if (job.phase && job.phase !== phase) {
          phase = job.phase;
          console.error(`${phase}...`);
        }
        await sleep(1500);
        job = await call("GET", `/v1/admin/ssh/installations/${enc(job.id)}`);
      }
      if (job.state !== "done" || !job.result)
        throw new CliError(job.error ?? "ssh_install_failed", `check that "ssh ${host}" works, then try again`);
      const result = job.result;
      print(result, () => `installed Mingle on ${host} and added ${result.id}`);
      return true;
    }
    case "reconnect": {
      const id = need(
        args[0],
        "ssh_host_required",
        'usage: mingle ssh reconnect <ssh-id>; "mingle ssh list" lists them',
      );
      const host = await call<SshHost>("POST", `/v1/admin/ssh/hosts/${enc(id)}/reconnect`);
      print(host, () => hostLine(host));
      return true;
    }
    case "remove": {
      const id = need(args[0], "ssh_host_required", 'usage: mingle ssh remove <ssh-id>; "mingle ssh list" lists them');
      await call("DELETE", `/v1/admin/ssh/hosts/${enc(id)}`);
      print({ ok: true }, () => `removed ${id}; the Mingle on that host keeps running until stopped there`);
      return true;
    }
  }
  throw new CliError("unknown_command", `"ssh ${action}" is not a mingle command; run "mingle ssh --help"`);
}

// ----------------------------------------------------------------- main

/** The settings and management commands; false when the command is another module's. */
export async function manageCommand(
  group: string,
  action: string | undefined,
  args: string[],
  flags: Flags,
): Promise<boolean> {
  switch (group) {
    case "avatar": {
      const usage = "usage: mingle avatar <image-path> | mingle avatar --clear";
      const { call, base } = scope(flags, usage.replace(/^usage: /, ""));
      await avatar(call, base, action, flags, usage);
      return true;
    }
    case "agent":
      return agentCommand(action, args, flags);
    case "chat":
      return chatCommand(action, args, flags);
    case "access":
      return accessCommand(action, args, flags);
    case "message":
      return messageCommand(action, args, flags);
    case "harnesses":
    case "harness":
      return harnessCommand(group, action, args, flags);
    case "connections":
    case "connect":
    case "reconnect":
    case "claim":
      return connectionCommand(group, action, args, flags);
    case "ssh":
      return sshCommand(action, args, flags);
    case "task":
      return taskCommand(action, args, flags);
  }
  return false;
}

interface TaskDetail {
  id: string;
  title: string;
  status: string;
  line: string | null;
  brief: string | null;
  summary: string | null;
  progress: string | null;
  waitingFor?: string | null;
  error: string | null;
  createdAt: number;
  source: { id: string; sender: string | null; body: string; createdAt: number } | null;
  actions: { at: number; tool: string; detail: string }[];
  live: { kind: "thinking" | "tool"; tool: string | null } | null;
  tells: { at: number; text: string }[];
  messages: { id: string; direction: "in" | "out"; sender: string | null; body: string; createdAt: number }[];
}

/**
 * A task in full, starting work that stopped with an error again, and the owner's own words to a
 * task (docs/spec.md 4.13 "任务详情"), as the console's task page has them. The rest of `task` is
 * the agent's own (src/cli/main.ts).
 */
async function taskCommand(action: string | undefined, args: string[], flags: Flags): Promise<boolean> {
  switch (action) {
    case "show": {
      const usage = "usage: mingle task show <task-id>";
      const id = need(args[0], "task_id_required", usage);
      const { call, base } = scope(flags, usage.replace(/^usage: /, ""));
      const task = await call<TaskDetail>("GET", `${base}/tasks/${enc(id)}`);
      print(task, () => taskText(task));
      return true;
    }
    case "retry": {
      const usage = "usage: mingle task retry <task-id>";
      const id = need(args[0], "task_id_required", usage);
      const { call, base } = scope(flags, usage.replace(/^usage: /, ""));
      const task = await call<{ id: string; title: string }>("POST", `${base}/tasks/${enc(id)}/retry`);
      print(task, () => `${task.id} (${task.title}) starts again from where it stopped`);
      return true;
    }
    case "continue": {
      const usage = "usage: mingle task continue <task-id>";
      const id = need(args[0], "task_id_required", usage);
      const { call, base } = scope(flags, usage.replace(/^usage: /, ""));
      const task = await call<{ id: string; title: string }>("POST", `${base}/tasks/${enc(id)}/continue`);
      print(task, () => `${task.id} (${task.title}) carries on from where it stopped`);
      return true;
    }
    case "stop": {
      const usage = "usage: mingle task stop <task-id>";
      const id = need(args[0], "task_id_required", usage);
      const { call, base, self } = scope(flags, usage.replace(/^usage: /, ""));
      // The owner's stop is the console's close: the agent hears of it.
      const result = await call<{ changed: boolean }>("POST", `${base}/tasks/${enc(id)}/${self ? "stop" : "close"}`);
      print(result, () => (result.changed ? `${id} stopped; its line ends` : `${id} was already finished`));
      return true;
    }
    case "tell": {
      // Inside a session, `task tell` is the main session passing something on (src/cli/main.ts).
      if (!flags.agent) return false;
      const usage = "usage: mingle task tell <task-id> --agent <agent>, what to add on standard input";
      const id = need(args[0], "task_id_required", usage);
      const text = need((await readStdin()).trim(), "text_required", usage);
      const task = await adminClient()<{ id: string; title: string }>(
        "POST",
        `/v1/admin/agents/${enc(flags.agent)}/tasks/${enc(id)}/tell`,
        { text },
      );
      print(task, () => `added to ${task.id} (${task.title}); the work hears it without interrupting the agent`);
      return true;
    }
  }
  return false;
}

function taskText(task: TaskDetail): string {
  const lines = [`${task.id}  ${task.line ?? task.status}  ${task.title}`, `started ${time(task.createdAt)}`];
  if (task.source) lines.push("", `asked by ${task.source.sender ?? "someone"} (${task.source.id}):`, task.source.body);
  if (task.brief) lines.push("", "brief:", task.brief);
  if (task.actions.length || task.live) {
    lines.push("", "steps:");
    for (const a of task.actions) lines.push(`  ${time(a.at)}  ${a.tool}${a.detail ? `: ${a.detail}` : ""}`);
    if (task.live) lines.push(`  now  ${task.live.kind === "tool" ? (task.live.tool ?? "tool") : "thinking"}`);
  }
  const said = [
    ...task.messages.map((m) => ({
      at: m.createdAt,
      text: `${m.direction === "out" ? "->" : "<-"} ${m.sender ?? "someone"}: ${m.body}`,
    })),
    ...task.tells.map((t) => ({ at: t.at, text: `owner (console): ${t.text}` })),
  ].sort((a, b) => a.at - b.at);
  if (said.length) {
    lines.push("", "said:");
    for (const s of said) lines.push(`  ${time(s.at)}  ${s.text.replace(/\n/g, " ")}`);
  }
  if (task.summary) lines.push("", "summary:", task.summary);
  if (task.error) lines.push("", `error: ${task.error}`);
  else {
    const where = [
      task.progress && task.line !== "done" ? `progress: ${task.progress}` : "",
      task.line === "waiting" && task.waitingFor ? `waiting for: ${task.waitingFor}` : "",
      task.line === "paused"
        ? `paused: it stopped before finishing; continue it with: mingle task continue ${task.id}`
        : "",
    ].filter(Boolean);
    if (where.length) lines.push("", ...where);
  }
  return lines.join("\n");
}

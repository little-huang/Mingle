import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import QRCode from "qrcode";
import type { CredentialField, OnboardingMethod, PermissionId, Platform, Trust } from "../channels/channel.ts";
import { CHECK_MIN_INTERVAL_MS, checkCommand, checkMatch, checkUntil } from "../core/check.ts";
import { exportSanitizedPreset, parseRulesPreset } from "../core/ding-rules.ts";
import { sendTarget } from "../core/direct.ts";
import { contactAlias, MingleError, notFound } from "../core/errors.ts";
import { excerpt, renderMessage } from "../core/format.ts";
import { readRole } from "../core/home.ts";
import { renderManual } from "../core/manual.ts";
import { AVATAR_MAX_BYTES, type Mingle, mimeOf, type ProxyPatch, UPLOAD_MAX_BYTES } from "../core/mingle.ts";
import * as people from "../core/people.ts";
import { parseQuiet } from "../core/quiet.ts";
import { nextFire, parseDuration } from "../core/schedule.ts";
import type { HarnessInfo } from "../harness/harness.ts";
import { readSshConfig } from "../platform/ssh-config.ts";
import {
  type Agent,
  type Chat,
  type Connection,
  type Contact,
  contactName,
  type Handoff,
  type HearPace,
  type Message,
  type Reminder,
  type Task,
  type TaskStatus,
} from "../store/store.ts";
import { VERSION } from "../version.ts";
import { remoteGateway, remoteResponse } from "./remote.ts";

/** `line`: the task a line's token is scoped to (docs/spec.md 4.13); absent for the main session. */
type Env = { Variables: { agent: Agent; line: string | undefined } };

const TASK_STATUSES: readonly TaskStatus[] = ["todo", "in_progress", "done", "closed"];

/** What a line may write (docs/spec.md 4.13): answer about its task, fetch files, report, finish or stop it. */
const LINE_WRITES: readonly (readonly [string, RegExp])[] = [
  ["POST", /^\/v1\/agent\/messages\/(reply|send)$/],
  ["POST", /^\/v1\/agent\/files\/[^/]+\/download$/],
  ["POST", /^\/v1\/agent\/tasks\/[^/]+\/done$/],
  ["POST", /^\/v1\/agent\/tasks\/(progress|wait)$/],
  // Only to close its own task, when someone says to stop (checked in the route).
  ["PATCH", /^\/v1\/agent\/tasks\/[^/]+$/],
];

/**
 * What an agent may do about itself through `/v1/agent/me/*` (docs/spec.md 5.3 "自身设置"), as
 * paths under `/v1/admin/agents/<its id>`: what a person can do about it in the console, it can do
 * from its session too, on this computer or an SSH host. Its picture, name, role, brain, effort,
 * tidy-up, who may reach it and how many lines it runs; the settings of its own chats; its messages
 * that need handling; its tasks; its environment variables, by name only: values go in and never
 * come out. Its life (pause, reset, delete) stays with the owner.
 */
const SELF_ROUTES: readonly (readonly [string, RegExp])[] = [
  ["GET", /^$/],
  ["PATCH", /^$/],
  ["PUT", /^\/avatar$/],
  ["DELETE", /^\/avatar$/],
  ["PUT", /^\/(role|tidy|ask-all|max-lines|quiet)$/],
  ["GET", /^\/(groups|access|needs)$/],
  ["GET", /^\/chats\/[^/]+$/],
  ["PUT", /^\/chats\/[^/]+\/(listen|stand-in|group-progress|hearing|bot-turn-limit|note)$/],
  ["DELETE", /^\/chats\/[^/]+\/hearing$/],
  ["POST", /^\/(contacts|chats)\/[^/]+\/access$/],
  ["POST", /^\/messages\/(retry|ignore)$/],
  // Its own tasks in full, starting work that stopped with an error again, stopping one (docs/spec.md 4.13).
  ["GET", /^\/tasks\/[^/]+$/],
  ["POST", /^\/tasks\/[^/]+\/(retry|continue|stop)$/],
  // Names of its variables, never values (docs/spec.md 4.4): set and delete only.
  ["GET", /^\/env$/],
  ["PUT", /^\/env\/[^/]+$/],
  ["DELETE", /^\/env\/[^/]+$/],
];

/** What an agent may change about itself in one `PATCH /v1/agent/me`. */
const SELF_PATCH_KEYS = new Set([
  "name",
  "role",
  "harness",
  "model",
  "effort",
  "tidy",
  "askAll",
  "maxLines",
  "quietHours",
]);

/**
 * The owner's routes that are not one agent's, which an agent may use from its session
 * (`/v1/agent/owner/*`, docs/spec.md 5.3): the brains on this computer, their models and usage,
 * and the usage ping's switch. Reconnecting a chat app is checked to be one of its own.
 */
const OWNER_ROUTES: readonly (readonly [string, RegExp])[] = [
  ["GET", /^\/harnesses$/],
  ["GET", /^\/harnesses\/[^/]+\/models$/],
  ["GET", /^\/brains$/],
  ["GET", /^\/brains\/[^/]+\/(usage|sign-in|update)$/],
  ["GET", /^\/telemetry$/],
  ["PUT", /^\/telemetry$/],
  ["POST", /^\/connections\/[^/]+\/reconnect$/],
];

/**
 * The local API. Two kinds of caller:
 * - /v1/agent/*: the `mingle` CLI run by an agent, authenticated by its per-launch token.
 * - /v1/admin/*: the owner (CLI or console), authenticated by the admin token in runtime.json.
 */
export function createApi(mingle: Mingle): Hono<Env> {
  const app = new Hono<Env>();
  const { store } = mingle;
  /** The chat apps the owner added: the private chat is built in, not one of them (docs/spec.md 6.9). */
  const chatApps = (agentId: string) => store.connections(agentId).filter((n) => !mingle.isBuiltin(n));
  /** The installed harness, or the reason it cannot serve an agent. */
  const requireHarness = async (id: string) => {
    const listed = (list: readonly HarnessInfo[]) => list.find((h) => h.id === id);
    // The list is cached; look again before refusing, in case it was just installed or updated.
    let found = listed(await mingle.availableHarnesses());
    if (!found || found.disabled) found = listed(await mingle.availableHarnesses(true));
    if (!found) throw new MingleError("harness_unavailable", `${id} is not installed here`);
    if (found.disabled) throw new MingleError(found.disabled.code, found.disabled.reason);
  };

  app.onError((error, c) => {
    if (error instanceof MingleError) {
      return c.json({ error: error.code, next: error.next }, error.status as 400);
    }
    // c.req.json() throws a SyntaxError on a malformed body: the caller's fault, not a bug.
    if (error instanceof SyntaxError) {
      return c.json({ error: "invalid_json", next: "the request body is not valid JSON" }, 400);
    }
    mingle.log(`api: ${error.stack ?? error.message}`);
    return c.json({ error: "internal", next: "this is a Mingle bug; check ~/.mingle/logs" }, 500);
  });

  app.get("/v1/health", (c) => c.json({ ok: true, version: VERSION }));

  app.get("/v1/ssh-avatars/:host/:file", async (c) => {
    const file = c.req.param("file");
    if (!/^[a-zA-Z0-9_-]+\.(png|jpg|jpeg|webp)$/.test(file)) return c.body(null, 404);
    return remoteResponse(
      await mingle.remotes.request(c.req.param("host"), { method: "GET", path: `/v1/avatars/${file}` }),
    );
  });

  /**
   * An agent's picture, for <img> tags that cannot send the admin token. The file name is
   * random and only served while it is current; other sites may not embed it.
   */
  app.get("/v1/avatars/:file", (c) => {
    const path = mingle.avatarPath(c.req.param("file"));
    if (!path || !existsSync(path)) return c.body(null, 404);
    const ext = path.slice(path.lastIndexOf(".") + 1);
    return c.body(readFileSync(path), 200, {
      "content-type": ext === "jpg" ? "image/jpeg" : `image/${ext}`,
      "cache-control": "private, max-age=31536000, immutable",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
    });
  });

  // ------------------------------------------------------------------ agent

  app.use("/v1/agent/*", async (c, next) => {
    const token = c.req.header("authorization")?.replace(/^Bearer /, "") ?? "";
    const agent = mingle.agentForToken(token);
    if (!agent) {
      throw new MingleError(
        "unauthorized",
        "MINGLE_TOKEN is missing or stale; this command only works inside an agent's session",
        401,
      );
    }
    c.set("agent", agent);
    c.set("line", mingle.lineForToken(token));
    // A line speaks for its agent about its task only: it reads freely, and writes only these.
    if (
      c.get("line") &&
      c.req.method !== "GET" &&
      !LINE_WRITES.some(([method, path]) => method === c.req.method && path.test(new URL(c.req.url).pathname))
    ) {
      throw new MingleError(
        "line_out_of_scope",
        "this session works on one task: it can reply and send about that task, fetch files, say how far it is with task status, finish it with task done or close it when told to stop, nothing else",
        403,
      );
    }
    // A command from the agent is progress in its turn, whatever the harness reports.
    mingle.runtime(agent.id)?.noteProgress();
    await next();
  });

  const render = (agent: Agent, m: Message) => renderMessage(store, m, { agentName: agent.name });

  /**
   * A line replies only about its task: to the message it came from, to what it said itself, or to
   * follow-ups handed to it. Throws otherwise.
   */
  const lineScope = (taskId: string, message?: Message) => {
    const task = store.taskById(taskId);
    if (task && message && (message.lineTaskId === task.id || message.id === task.fromMessage)) return;
    throw new MingleError(
      "line_out_of_scope",
      `this session works on ${task?.id ?? taskId} ("${task?.title ?? ""}"): speak only about it, in the chat it came from`,
      403,
    );
  };

  app.get("/v1/agent/whoami", (c) => {
    const agent = c.get("agent");
    const connections = chatApps(agent.id).map((n) => ({
      platform: n.platform,
      bot: n.botName,
      state: mingle.isLive(n.id) ? n.state : n.state === "connected" ? "reconnecting" : n.state,
    }));
    const line = c.get("line");
    // What it is doing at once: each line's task and how far it is (docs/spec.md 4.13).
    // Finished work stays out unless asked for (`whoami --all`): a line that is done still rests idle.
    const all = c.req.query("all") === "1";
    const doing = (line ? [store.taskById(line)].filter((t) => t !== undefined) : store.lineTasks(agent.id, 0))
      .filter((t) => t.status !== "closed" && t.lineState !== "ended" && (all || t.status !== "done"))
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        line: t.lineState,
        waitingFor: t.waitingFor,
        from: t.fromMessage,
        chat: t.fromChat,
      }));
    return c.json({
      name: agent.name,
      harness: agent.harness,
      home: mingle.homeDir(agent),
      quietHours: agent.quietHours,
      connections,
      ...(line ? { line } : {}),
      doing,
    });
  });

  app.get("/v1/agent/manual", (c) => {
    const agent = c.get("agent");
    // The same guide the session opened with, so the variable names match what it can read.
    const names = mingle.options.harness.acceptsEnv?.(agent.harness) === false ? [] : store.envNames(agent.id);
    const task = c.get("line") ? store.taskById(c.get("line") as string) : undefined;
    return c.text(
      renderManual(
        agent.name,
        readRole(mingle.homeDir(agent)),
        process.platform,
        names.map((v) => v.name),
        task ? { taskId: task.id, title: task.title, home: mingle.homeDir(agent) } : undefined,
      ),
    );
  });

  // After the owner's stop, nothing the stopped work produces reaches a chat (docs/spec.md 4.3).
  const refuseIfStopped = (agent: Agent) => {
    if (mingle.runtime(agent.id)?.halted)
      throw new MingleError(
        "agent_stopped",
        "the owner stopped this work with /stop. Do not finish or report on it; wait for the next message",
        409,
      );
  };

  app.post("/v1/agent/messages/reply", async (c) => {
    const agent = c.get("agent");
    refuseIfStopped(agent);
    const body = await c.req.json<{ messageId: string; text: string; files?: string[] }>();
    const original = store.agentMessage(agent.id, body.messageId);
    if (!original) throw notFound("message", body.messageId);
    const line = c.get("line");
    if (line) lineScope(line, original);
    // The line's own task, or the one a line works on for this message (docs/spec.md 4.13).
    const task = line ? store.taskById(line) : store.threadlessLine(agent.id, original.id);
    // A line answering the message it works for, with a thread open: the result, for the whole chat.
    const result = Boolean(line && task?.threadChat && original.id === task.fromMessage);
    const report = await mingle.outbox.send(agent.id, {
      chatId: original.chatId,
      text: body.text ?? "",
      replyTo: original.id,
      files: resolveFiles(mingle.homeDir(agent), body.files),
      lineTaskId: line,
      // The main session acknowledging work a line took on: the work gets a thread of its own.
      ...(!line && task ? { inThread: { title: task.title } } : {}),
      ...(result ? { inChat: true } : {}),
    });
    // What it answers in the thread is how far it is; the answer to the message itself is the result.
    if (task) mingle.lineSpoke(task.id, report, { progress: Boolean(line) && original.id !== task.fromMessage });
    // The main session acknowledged work a line took on, where no thread opened for it: the work
    // gets a progress card of its own (docs/spec.md 4.13).
    if (!line && task && report.state === "sent") mingle.openTaskCard(task.id);
    return c.json(report);
  });

  app.post("/v1/agent/messages/send", async (c) => {
    const agent = c.get("agent");
    refuseIfStopped(agent);
    const body = await c.req.json<{
      to?: string;
      chatId?: string;
      text: string;
      files?: string[];
      replyPlatformId?: string;
      refSender?: string;
    }>();
    // A chat, or a person by contact or person ID: their direct chat, opened if need be.
    const to = body.to ?? body.chatId ?? "";
    const line = c.get("line");
    // A line sends only about its task: into its thread, or under the message it came from.
    const task = line ? store.taskById(line) : undefined;
    if (line && (!task?.fromChat || (to && to !== task.fromChat && to !== task.threadChat))) lineScope(line);
    if (!line && !to)
      throw new MingleError("chat_required", "usage: mingle message send --to <chat-id | contact-id> <<'MSG' ... MSG");
    // A thread opened under the message: everything but the result goes there (docs/spec.md 4.13).
    const inOwnThread = Boolean(task?.threadChat && task.threadChat !== task.fromChat);
    const chatId = task
      ? ((inOwnThread ? task.threadChat : task.fromChat) as string)
      : await sendTarget(store, (id) => mingle.liveConnection(id), agent.id, to);
    const replyPlatformId = body.replyPlatformId?.trim() || undefined;
    const refSender = body.refSender?.trim() || undefined;
    const report = await mingle.outbox.send(agent.id, {
      chatId,
      text: body.text ?? "",
      ...(task?.fromMessage && !inOwnThread
        ? { replyTo: task.fromMessage }
        : replyPlatformId
          ? { replyToPlatformId: replyPlatformId, ...(refSender ? { replyToSender: refSender } : {}) }
          : {}),
      // No thread yet: the line's first word about its work opens one, where the chat app can.
      ...(task?.fromMessage && !task.threadChat ? { inThread: { title: task.title } } : {}),
      files: resolveFiles(mingle.homeDir(agent), body.files),
      lineTaskId: line,
    });
    if (task) mingle.lineSpoke(task.id, report, { progress: true });
    return c.json(report);
  });

  app.get("/v1/agent/chats", (c) => {
    const agent = c.get("agent");
    return c.json(
      store.agentChats(agent.id).map((chat) => ({
        id: chat.id,
        platform: chat.platform,
        kind: chat.kind,
        name: chat.name,
        lastAt: chat.lastAt,
      })),
    );
  });

  app.get("/v1/agent/chats/:id", async (c) => {
    const agent = c.get("agent");
    const chat = store.agentChat(agent.id, c.req.param("id"));
    if (!chat) throw notFound("chat", c.req.param("id"));
    const connection = store.connection(chat.connectionId);
    const live = mingle.liveConnection(chat.connectionId);
    let members: { id: string; name: string }[] | null = null;
    if (live?.capabilities().listMembers) {
      const ref = { platformId: chat.platformId, kind: chat.kind, ...(chat.name ? { name: chat.name } : {}) };
      // Each member as a contact, so the agent can name them anywhere a contact ID goes (send --to).
      members = (await live.listMembers(ref))
        .filter((m) => m.id && m.id !== live.bot.id)
        .map((m) => {
          let contact = store.touchContact(chat.connectionId, m.id, m.name);
          if (m.isBot && !contact.isBot) contact = store.setContactBot(contact.id, true) ?? contact;
          return {
            id: contact.id,
            name: contactName(contact) ?? m.name,
            profile: contact.profile,
            bot: contact.isBot,
          };
        });
    }
    // A group that hears everything (or a thread of one): how often it reaches the agent.
    const group = chat.parentId ? store.chat(chat.parentId) : chat;
    const hearing = chat.kind !== "dm" && group?.listen ? mingle.hearingView(group) : null;
    // What the owner set for this group, so the agent can say what it is when asked (docs/spec.md 5.3).
    const settings = chatSettings(agent.id, chat.id).group;
    return c.json({
      id: chat.id,
      platform: connection?.platform,
      kind: chat.kind,
      name: chat.name,
      note: chat.note,
      members,
      hearing,
      settings,
    });
  });

  /**
   * The agent sets how often a group that hears everything reaches it (docs/spec.md 4.2):
   * `{ "every": "1h" }`, `{ "mute": true }` (until someone addresses it there) or `{ "default": true }`.
   */
  app.put("/v1/agent/chats/:id/hearing", async (c) => {
    const body = await c.req.json<{ every?: unknown; mute?: unknown; default?: unknown }>();
    const given = [body.every !== undefined, body.mute === true, body.default === true].filter(Boolean).length;
    if (given !== 1)
      throw new MingleError(
        "hearing_invalid",
        'send one of { "every": "1h" }, { "mute": true } or { "default": true }',
      );
    if (body.every !== undefined && typeof body.every !== "string")
      throw new MingleError("hearing_invalid", 'give "every" as a duration, like "1h"');
    const pace: HearPace =
      typeof body.every === "string"
        ? { kind: "every", ms: parseDuration(body.every) }
        : body.mute === true
          ? { kind: "muted" }
          : { kind: "auto" };
    const { chat, view } = mingle.setHearPace(c.get("agent").id, c.req.param("id"), pace);
    return c.json({ chat: chat.id, ...view });
  });

  /**
   * The agent adds or removes a name a group calls it by (docs/spec.md 4.2): `{ "alias": "小跟班" }`.
   * A thread stands for its group.
   */
  for (const method of ["post", "delete"] as const) {
    app[method]("/v1/agent/chats/:id/aliases", async (c) => {
      const { alias } = objectBody(await c.req.json<unknown>());
      if (typeof alias !== "string") throw new MingleError("alias_invalid", 'send { "alias": "<name>" }');
      const { chat, aliases } = mingle.alias(c.get("agent").id, c.req.param("id"), alias, method === "post");
      return c.json({ chat: chat.id, aliases });
    });
  }

  const contactView = (k: Contact & { platform: Platform; owner: boolean }) => ({
    id: k.id,
    platform: k.platform,
    name: contactName(k),
    platformName: k.name,
    alias: k.alias,
    owner: k.owner,
    bot: k.isBot && !k.owner,
    person: k.personId,
    linkedBy: k.linkedBy,
    profile: k.profile,
  });

  app.get("/v1/agent/contacts", (c) => {
    // `q`: words that must all appear in one of their names (given, platform or person), any case.
    const words = (c.req.query("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const all = store.agentContacts(c.get("agent").id);
    const found = words.length
      ? all.filter((k) => {
          const names = [contactName(k), k.name, k.alias].filter(Boolean).join(" ").toLowerCase();
          return words.every((w) => names.includes(w));
        })
      : all;
    return c.json(found.map(contactView));
  });

  app.get("/v1/agent/contacts/:id", (c) => c.json(people.info(store, c.get("agent").id, c.req.param("id"))));

  /** Name a contact, or the person it belongs to (every account of theirs shows the name). */
  app.patch("/v1/agent/contacts/:id", async (c) => {
    const agent = c.get("agent");
    const id = c.req.param("id");
    const body = await c.req.json<{ name?: unknown }>();
    people.rename(store, agent.id, id, contactAlias(body.name));
    const { person, accounts } = people.resolve(store, agent.id, id);
    return c.json({ id, name: person?.name ?? contactName(accounts[0]) });
  });

  app.post("/v1/agent/contacts/link", async (c) => {
    const agent = c.get("agent");
    const body = await c.req.json<{ ids?: unknown }>();
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
    const person = people.link(store, agent.id, ids, "agent");
    return c.json(people.info(store, agent.id, person.id));
  });

  app.post("/v1/agent/contacts/:id/unlink", (c) => {
    const agent = c.get("agent");
    people.unlink(store, agent.id, c.req.param("id"), "agent");
    return c.json({ ok: true });
  });

  app.put("/v1/agent/contacts/:id/note", async (c) => {
    const agent = c.get("agent");
    const body = await c.req.json<{ note?: unknown }>();
    if (body.note !== null && typeof body.note !== "string") {
      throw new MingleError("note_invalid", "pass the note on standard input, or --clear to remove it");
    }
    const person = people.writeNote(store, agent.id, c.req.param("id"), body.note);
    return c.json({ person: person?.id ?? null, note: person?.note ?? null });
  });

  /** The agent's note on a chat (docs/spec.md 5.1 "chat note"): `{ "note": "..." }`, or null to remove it. */
  app.put("/v1/agent/chats/:id/note", async (c) => {
    const body = objectBody(await c.req.json<unknown>());
    const chat = mingle.setChatNote(c.get("agent").id, c.req.param("id"), body.note ?? null);
    return c.json({ chat: chat.id, note: chat.note });
  });

  app.get("/v1/agent/chats/:id/messages", (c) => {
    const agent = c.get("agent");
    const chat = store.agentChat(agent.id, c.req.param("id"));
    if (!chat) throw notFound("chat", c.req.param("id"));
    const limit = clamp(Number(c.req.query("limit") ?? 30), 1, 200);
    const around = c.req.query("around");
    const since = c.req.query("since");
    const before = c.req.query("before");
    if ([around, since, before].filter(Boolean).length > 1)
      throw new MingleError("flags_conflict", "pass only one of --before, --since and --around");
    if (before && !store.hasMessage(chat.id, before)) throw notFound("message", before);
    const messages = around
      ? store.chatAround(chat.id, around, limit)
      : since
        ? store.chatSince(chat.id, since, limit)
        : store.chatMessages(chat.id, limit, before);
    if (!messages) throw notFound("message", around ?? since ?? "");
    return c.json(messages.map((m) => ({ id: m.id, text: render(agent, m) })));
  });

  app.get("/v1/agent/messages/search", (c) => {
    const agent = c.get("agent");
    const q = (c.req.query("q") ?? "").trim();
    if (!q)
      throw new MingleError("query_required", 'pass what to search for, like: mingle message search "ridge route"');
    const chatId = c.req.query("in");
    if (chatId && !store.agentChat(agent.id, chatId)) throw notFound("chat", chatId);
    const messages = store.search(agent.id, q, chatId, clamp(Number(c.req.query("limit") ?? 20), 1, 100));
    // Each hit is the text around the match, not the whole message (docs/spec.md 5.3).
    return c.json(
      messages.map((m) => ({ id: m.id, chat: m.chatId, text: render(agent, { ...m, body: excerpt(m.body, q) }) })),
    );
  });

  app.get("/v1/agent/messages/:id", (c) => {
    const agent = c.get("agent");
    const msg = store.agentMessage(agent.id, c.req.param("id"));
    if (!msg) throw notFound("message", c.req.param("id"));
    const connection = store.connection(msg.chat.connectionId);
    return c.json({
      id: msg.id,
      chatId: msg.chatId,
      chat: {
        id: msg.chat.id,
        platform: connection?.platform ?? "unknown",
        kind: msg.chat.kind,
        name: msg.chat.name,
      },
    });
  });

  app.post("/v1/agent/files/:id/download", async (c) => {
    const agent = c.get("agent");
    const { to, dir } = await c.req.json<{ to?: string; dir?: string }>();
    const found = store.attachment(agent.id, c.req.param("id"));
    if (!found) throw notFound("file", c.req.param("id"));
    const live = mingle.liveConnection(found.chat.connectionId);
    if (!live) throw new MingleError("not_connected", "the chat app connection is offline; try again in a minute", 503);
    if (!live.capabilities().fileDownload) {
      throw new MingleError("unsupported", "this chat app does not let bots download files");
    }
    const destination = to ?? (dir ? resolve(dir, basename(found.attachment.name)) : undefined);
    if (!destination || !isAbsolute(destination))
      throw new MingleError("invalid_path", "the download path must be absolute");
    const target = resolve(destination);
    mkdirSync(dirname(target), { recursive: true });
    await live.download({ id: found.attachment.ref, name: found.attachment.name }, target);
    return c.json({ path: target, name: found.attachment.name });
  });

  app.post("/v1/agent/tasks", async (c) => {
    const agent = c.get("agent");
    const body = await c.req.json<{ title: string; from?: string }>();
    if (!body.title?.trim())
      throw new MingleError("title_required", 'give the task a title: mingle task create "Compare the routes"');
    let fromChat: string | null = null;
    if (body.from) {
      const message = store.agentMessage(agent.id, body.from);
      if (!message) throw notFound("message", body.from);
      fromChat = message.chatId;
    }
    return c.json(
      store.createTask({ agentId: agent.id, title: body.title.trim(), fromMessage: body.from ?? null, fromChat }),
    );
  });

  app.get("/v1/agent/tasks", (c) => {
    const agent = c.get("agent");
    const line = c.get("line");
    // A line sees the task it works on.
    if (line) return c.json([store.taskById(line)].filter(Boolean));
    return c.json(store.tasks(agent.id, c.req.query("all") === "1"));
  });

  /** Start a line for work that takes a while (docs/spec.md 4.13): the brief comes on standard input. */
  app.post("/v1/agent/tasks/run", async (c) => {
    const agent = c.get("agent");
    refuseIfStopped(agent);
    const body = await c.req.json<{
      title?: string;
      from?: string;
      chat?: string;
      brief?: string;
      harness?: string;
      model?: string;
    }>();
    if (!body.title?.trim())
      throw new MingleError(
        "title_required",
        'give the task a title: mingle task run "Fix the login" --from <message-id>',
      );
    if (body.from && body.chat)
      throw new MingleError("flags_conflict", "pass --from <message-id> or --chat <chat-id>, not both");
    if (!body.from && !body.chat)
      throw new MingleError(
        "from_required",
        "pass --from <message-id>: the message the work is for, where it answers; or --chat <chat-id> when no message asked for it (a reminder)",
      );
    if (!body.brief?.trim())
      throw new MingleError("brief_required", "pass the brief on standard input: what to do, and what done looks like");
    const harness = body.harness?.trim() || undefined;
    const model = body.model?.trim() || undefined;
    if (harness) await requireHarness(harness);
    const task = mingle.runTask(agent.id, {
      title: body.title.trim(),
      ...(body.from ? { from: body.from } : { chat: body.chat as string }),
      brief: body.brief.trim(),
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
    });
    // Whether the acknowledgement opens a thread for the work, so the main session can say where to follow it.
    return c.json({ ...task, thread: task.threadChat ? "existing" : mingle.canOpenThread(task) ? "opens" : "none" });
  });

  /** Pass a message, a note, or both on to a line. */
  app.post("/v1/agent/tasks/:id/tell", async (c) => {
    const agent = c.get("agent");
    const body = await c.req.json<{ text?: string; from?: string }>();
    return c.json(
      mingle.tellTask(agent.id, c.req.param("id"), {
        ...(body.text ? { text: body.text } : {}),
        ...(body.from ? { from: body.from } : {}),
      }),
    );
  });

  /** A line finishes its task with a summary for the main session. */
  app.post("/v1/agent/tasks/:id/done", async (c) => {
    const agent = c.get("agent");
    const line = c.get("line");
    if (line !== c.req.param("id")) {
      throw new MingleError(
        "line_only",
        line
          ? `this session works on ${line}; finish that one`
          : "task done is how a line finishes its task; for your own, use task update <id> --status done",
        403,
      );
    }
    const { summary } = await c.req.json<{ summary?: string }>();
    return c.json(mingle.doneTask(agent.id, line, summary ?? ""));
  });

  /** A line says how far it is, for the console, where it has no thread to say it in (docs/spec.md 4.13). */
  app.post("/v1/agent/tasks/progress", async (c) => {
    const agent = c.get("agent");
    const line = c.get("line");
    if (!line) {
      throw new MingleError(
        "line_only",
        "task status is how a line says how far it is; tell people in the chat instead",
        403,
      );
    }
    const { text } = await c.req.json<{ text?: string }>();
    if (!text?.trim())
      throw new MingleError("text_required", 'say how far you are: mingle task status "Found the cause"');
    return c.json(mingle.taskProgress(agent.id, line, text));
  });

  /**
   * A line says what it waits for, then ends its turn (docs/spec.md 4.13 "等回复与已暂停"): the
   * console shows it as waiting for a reply, with this, instead of as paused.
   */
  app.post("/v1/agent/tasks/wait", async (c) => {
    const agent = c.get("agent");
    const line = c.get("line");
    if (!line) {
      throw new MingleError(
        "line_only",
        "task wait is how a line says it waits for someone's answer; you are the main session",
        403,
      );
    }
    const { text } = await c.req.json<{ text?: string }>();
    if (!text?.trim())
      throw new MingleError(
        "text_required",
        'say who you wait for, and for what: mingle task wait "Waiting for Sam to approve the permissions"',
      );
    return c.json(mingle.taskWait(agent.id, line, text));
  });

  app.patch("/v1/agent/tasks/:id", async (c) => {
    const agent = c.get("agent");
    const { status } = await c.req.json<{ status: TaskStatus }>();
    const line = c.get("line");
    // A line may close its own task when someone tells it to stop; nothing else.
    if (line && (line !== c.req.param("id") || status !== "closed")) {
      throw new MingleError(
        "line_out_of_scope",
        `this session can only close its own task when told to stop: task update ${line} --status closed`,
        403,
      );
    }
    if (!TASK_STATUSES.includes(status)) {
      throw new MingleError("invalid_status", `use one of: ${TASK_STATUSES.join(", ")}`);
    }
    return c.json(mingle.setTaskStatus(agent.id, c.req.param("id"), status, Boolean(line)));
  });

  type ReminderBody = {
    text?: string;
    in?: string;
    at?: string;
    every?: string;
    chat?: string;
    from?: string;
    check?: string;
    once?: boolean;
    for?: string;
    /** Fire only when the changed output matches this regular expression; null or "" clears it. */
    match?: string | null;
    isolated?: boolean;
    urgent?: boolean;
  };

  /**
   * What a reminder will be, from `reminder set`, or from `reminder edit` over the one it changes
   * (`before`): what the edit leaves out stays as it was, its next time included.
   */
  const planReminder = async (agent: Agent, body: ReminderBody, before?: Reminder) => {
    const text = (body.text ?? before?.body ?? "").trim();
    if (!text)
      throw new MingleError(
        "text_required",
        'say what to be reminded of: mingle reminder set "Check the forecast" --in 6h',
      );
    if (body.chat && !store.agentChat(agent.id, body.chat)) throw notFound("chat", body.chat);
    // Set for a message: its chat is the reminder's chat. An edit naming neither keeps both.
    const moved = body.chat !== undefined || body.from !== undefined;
    let chatId = before && !moved ? before.chatId : (body.chat ?? null);
    const sourceMessageId = before && !moved ? before.sourceMessageId : (body.from ?? null);
    if (body.from) {
      const source = store.agentMessage(agent.id, body.from);
      if (!source) throw notFound("message", body.from);
      if (body.chat && body.chat !== source.chatId) {
        throw new MingleError(
          "chat_mismatch",
          `${body.from} is in ${source.chatId}; leave out --chat when you pass --from`,
        );
      }
      chatId = source.chatId;
    }
    const command = body.check ?? before?.check?.command;
    if (body.for !== undefined && command === undefined)
      throw new MingleError("check_required", "--for goes with --check: it says how long to keep checking");
    if (body.once && command === undefined)
      throw new MingleError("check_required", "--once goes with --check: it ends the reminder after the first change");
    // `--match` changes what counts as news; an edit that leaves it out keeps the old one.
    const clearMatch = body.match === null || body.match === "";
    if (body.match !== undefined && !clearMatch && command === undefined)
      throw new MingleError(
        "check_required",
        "--match goes with --check: it says which output of the command is worth waking you for",
      );
    const match = clearMatch
      ? null
      : body.match !== undefined
        ? checkMatch(body.match)
        : body.check !== undefined && !before?.check
          ? null
          : (before?.check?.match ?? null);
    for (const key of ["isolated", "urgent"] as const)
      if (body[key] !== undefined && typeof body[key] !== "boolean")
        throw new MingleError(`${key}_invalid`, `give ${key} as true or false`);
    const isolated = body.isolated ?? before?.isolated ?? false;
    const urgent = body.urgent ?? before?.urgent ?? false;
    const now = Date.now();
    const timed = body.every !== undefined || body.in !== undefined || body.at !== undefined;
    let rule = "once";
    let next: number;
    if (!timed && before) {
      rule = before.rule;
      next = before.nextFireAt ?? now;
    } else if (body.every) {
      rule = body.every.includes(":") || body.every.includes("@") ? body.every : `every:${body.every}`;
      next = nextFire(rule, now);
    } else if (body.in) {
      next = now + parseDuration(body.in);
    } else if (body.at) {
      next = Date.parse(body.at);
      if (Number.isNaN(next) || next <= now) {
        throw new MingleError("invalid_time", "--at needs a future ISO 8601 time, like 2026-11-12T09:00+08:00");
      }
    } else {
      throw new MingleError("when_required", "pass one of --in 30m, --at <time> or --every daily@09:00");
    }
    if (command !== undefined && rule === "once")
      throw new MingleError("check_needs_every", "a check runs on a schedule: pass --every 5m with --check");
    if (command !== undefined && rule.startsWith("every:") && nextFire(rule, now) - now < CHECK_MIN_INTERVAL_MS)
      throw new MingleError("check_too_often", "check at most once a minute: --every 1m or longer");
    let check: {
      command: string;
      once: boolean;
      match: string | null;
      hash: string | null;
      until: number | null;
    } | null = null;
    // The first run's output goes back in this response only; only its hash is kept.
    let checkOutput: string | null = null;
    // Whether that output already matches `--match`: the agent may want to act on it now.
    let checkMatched: boolean | null = null;
    if (body.check !== undefined || (command !== undefined && !before?.check)) {
      // A new check runs once now: a broken command fails here, and the agent sees where things stand.
      const fresh = checkCommand(command as string);
      const until = checkUntil(body.for, now);
      const result = await mingle.probeCheck(agent.id, fresh, match);
      if (!result.ok)
        throw new MingleError(
          "check_failed",
          `the check ${result.error}. Fix the command and set the reminder again; it must exit 0`,
        );
      check = { command: fresh, once: body.once === true, match, hash: result.hash, until };
      checkOutput = result.output;
      checkMatched = match ? result.matched === true : null;
    } else if (before?.check) {
      let hash = before.check.hash;
      // A new `--match` on a running check: run it once now, as `set` does, so the agent hears if the
      // output already matches; that output becomes the baseline, so it is not told about it twice.
      if (match !== null && match !== before.check.match) {
        const result = await mingle.probeCheck(agent.id, before.check.command, match);
        if (!result.ok)
          throw new MingleError(
            "check_failed",
            `the check ${result.error}. Fix the command and edit the reminder again; it must exit 0`,
          );
        hash = result.hash;
        checkOutput = result.output;
        checkMatched = result.matched === true;
      }
      check = {
        command: before.check.command,
        once: body.once ?? before.check.once,
        match,
        hash,
        until: body.for !== undefined ? checkUntil(body.for, now) : before.check.until,
      };
    }
    return { text, rule, next, chatId, sourceMessageId, check, checkOutput, checkMatched, isolated, urgent };
  };

  /** What the first run of a new check said, sent back this once: its output, and whether it already matches. */
  const checkReport = (plan: { checkOutput: string | null; checkMatched: boolean | null }) => ({
    checkOutput: plan.checkOutput,
    ...(plan.checkMatched !== null ? { checkMatched: plan.checkMatched } : {}),
  });

  app.post("/v1/agent/reminders", async (c) => {
    const agent = c.get("agent");
    const plan = await planReminder(agent, await c.req.json<ReminderBody>());
    const reminder = store.createReminder({
      check: plan.check ? { ...plan.check, hash: plan.check.hash ?? "" } : null,
      agentId: agent.id,
      body: plan.text,
      rule: plan.rule,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      chatId: plan.chatId,
      sourceMessageId: plan.sourceMessageId,
      nextFireAt: plan.next,
      isolated: plan.isolated,
      urgent: plan.urgent,
    });
    return c.json(plan.check ? { ...reminder, ...checkReport(plan) } : reminder);
  });

  /** Change a reminder in place, keeping its ID (`reminder edit`): what is left out stays as it was. */
  app.patch("/v1/agent/reminders/:id", async (c) => {
    const agent = c.get("agent");
    const before = store.reminder(agent.id, c.req.param("id"));
    if (!before || before.nextFireAt === null) throw notFound("reminder", c.req.param("id"));
    const body = await c.req.json<ReminderBody>();
    const plan = await planReminder(agent, body, before);
    // A check running on the old command or schedule is let go; the next one runs on the new.
    if (before.check) mingle.abortCheck(agent.id, before.id);
    const reminder = store.updateReminder(agent.id, before.id, {
      body: plan.text,
      rule: plan.rule,
      chatId: plan.chatId,
      sourceMessageId: plan.sourceMessageId,
      nextFireAt: plan.next,
      check: plan.check,
      isolated: plan.isolated,
      urgent: plan.urgent,
    });
    if (!reminder) throw notFound("reminder", before.id);
    return c.json(plan.checkOutput !== null ? { ...reminder, ...checkReport(plan) } : reminder);
  });

  // "Not yet, look again in 2h": the next fire moves to `by` from now; a recurring reminder then keeps its rule.
  app.post("/v1/agent/reminders/:id/snooze", async (c) => {
    const agent = c.get("agent");
    const { by } = await c.req.json<{ by?: string }>();
    if (!by) throw new MingleError("duration_required", "say how long to wait: mingle reminder snooze r2 --by 2h");
    const next = Date.now() + parseDuration(by);
    const reminder = store.setReminderNext(agent.id, c.req.param("id"), next);
    if (!reminder) throw notFound("reminder", c.req.param("id"));
    return c.json(reminder);
  });

  app.get("/v1/agent/reminders", (c) => c.json(store.reminders(c.get("agent").id)));

  app.delete("/v1/agent/reminders/:id", (c) => {
    const agent = c.get("agent");
    if (!store.deleteReminder(agent.id, c.req.param("id"))) throw notFound("reminder", c.req.param("id"));
    mingle.abortCheck(agent.id, c.req.param("id"));
    return c.json({ ok: true });
  });

  /**
   * The agent's own settings (docs/spec.md 5.3 "自身设置"): the owner's route for that agent, for
   * the paths in SELF_ROUTES only. Over HTTP, so an agent on an SSH host can change them too.
   */
  const forwardSelf = async (c: Context<Env>, rest: string) => {
    const method = c.req.method;
    if (!SELF_ROUTES.some(([m, path]) => m === method && path.test(rest))) {
      throw new MingleError(
        "owner_only",
        'only your owner can change this, with the Mingle app or "mingle" in their terminal',
        403,
      );
    }
    const headers = new Headers({ authorization: `Bearer ${mingle.adminToken}` });
    const type = c.req.header("content-type");
    if (type) headers.set("content-type", type);
    let body: ArrayBuffer | undefined;
    if (method !== "GET") {
      if (Number(c.req.header("content-length") ?? 0) > AVATAR_MAX_BYTES + 1024) {
        throw new MingleError("avatar_too_large", "use an image under 2 MB", 413);
      }
      body = await c.req.arrayBuffer();
      if (method === "PATCH") {
        const patch = objectBody(JSON.parse(Buffer.from(body).toString("utf8") || "null"));
        const other = Object.keys(patch).filter((key) => !SELF_PATCH_KEYS.has(key));
        if (other.length || !Object.keys(patch).length)
          throw new MingleError(
            "owner_only",
            `you can change ${[...SELF_PATCH_KEYS].join(", ")} here${other.length ? `, not ${other.join(", ")}` : ""}`,
            403,
          );
      }
    }
    const search = new URL(c.req.url).search;
    const agentId = encodeURIComponent(c.get("agent").id);
    return app.fetch(
      new Request(`http://127.0.0.1/v1/admin/agents/${agentId}${rest}${search}`, {
        method,
        headers,
        ...(body?.byteLength ? { body } : {}),
      }),
    );
  };
  /**
   * The owner's routes an agent may use from its session (OWNER_ROUTES): the same handlers, so an
   * agent on an SSH host sees what the console shows there. A chat app it reconnects is its own.
   */
  app.all("/v1/agent/owner/*", async (c) => {
    const rest = c.req.path.slice("/v1/agent/owner".length);
    const method = c.req.method;
    if (!OWNER_ROUTES.some(([m, path]) => m === method && path.test(rest)))
      throw new MingleError(
        "owner_only",
        'only your owner can do this, with the Mingle app or "mingle" in their terminal',
        403,
      );
    const reconnect = /^\/connections\/([^/]+)\/reconnect$/.exec(rest);
    if (reconnect && store.connection(decodeURIComponent(reconnect[1] ?? ""))?.agentId !== c.get("agent").id)
      throw notFound("connection", decodeURIComponent(reconnect[1] ?? ""));
    const headers = new Headers({ authorization: `Bearer ${mingle.adminToken}` });
    const type = c.req.header("content-type");
    if (type) headers.set("content-type", type);
    const body = method === "GET" ? undefined : await c.req.arrayBuffer();
    return app.fetch(
      new Request(`http://127.0.0.1/v1/admin${rest}${new URL(c.req.url).search}`, {
        method,
        headers,
        ...(body?.byteLength ? { body } : {}),
      }),
    );
  });

  app.all("/v1/agent/me", (c) => forwardSelf(c, ""));
  app.all("/v1/agent/me/*", (c) => forwardSelf(c, c.req.path.slice("/v1/agent/me".length)));
  // The agent's picture, as `mingle avatar` sends it: the raw image bytes.
  app.on(["PUT", "DELETE"], "/v1/agent/avatar", (c) => forwardSelf(c, "/avatar"));

  // ------------------------------------------------------------------ admin

  app.use("/v1/admin/*", async (c, next) => {
    const token = c.req.header("authorization")?.replace(/^Bearer /, "");
    if (token !== mingle.adminToken)
      throw new MingleError("unauthorized", "admin token mismatch; is this the running Mingle?", 401);
    await next();
    // Conditional GET for console polling: unchanged JSON answers 304 so the UI skips parsing and re-renders.
    if (c.req.method !== "GET" || c.res.status !== 200) return;
    if (!c.res.headers.get("content-type")?.includes("application/json")) return;
    const body = Buffer.from(await c.res.arrayBuffer());
    const etag = `W/"${body.byteLength.toString(36)}-${hash("sha1", body, "base64url")}"`;
    const headers = new Headers(c.res.headers);
    headers.set("etag", etag);
    headers.set("cache-control", "no-cache");
    const inm = c.req.header("if-none-match");
    if (inm === etag || (inm?.includes(",") && inm.split(",").some((part) => part.trim() === etag))) {
      headers.delete("content-type");
      headers.delete("content-length");
      c.res = new Response(null, { status: 304, headers });
      return;
    }
    c.res = new Response(body, { status: 200, headers });
  });

  app.use("/v1/admin/*", remoteGateway(mingle.remotes));
  app.get("/v1/admin/ssh/config", async (c) => c.json(await readSshConfig()));
  app.get("/v1/admin/ssh/hosts", (c) => c.json(mingle.remotes.list()));
  app.post("/v1/admin/ssh/hosts", async (c) => c.json(await mingle.remotes.add(await c.req.json()), 201));
  app.post("/v1/admin/ssh/installations", async (c) => c.json(mingle.remotes.install(await c.req.json()), 202));
  app.get("/v1/admin/ssh/installations/:id", (c) => c.json(mingle.remotes.installation(c.req.param("id"))));
  /** Forget a host; the Mingle running there keeps running until stopped on that host. */
  app.delete("/v1/admin/ssh/hosts/:id", (c) => {
    mingle.remotes.remove(c.req.param("id"));
    return c.json({ ok: true });
  });
  /** Drop the SSH control connection and open a fresh one now. */
  app.post("/v1/admin/ssh/hosts/:id/reconnect", async (c) => c.json(await mingle.remotes.reconnect(c.req.param("id"))));

  /**
   * The private chat (docs/spec.md 6.9): what the agent said there that the owner has not seen. While
   * the console shows the chat, what arrives counts as seen at once, so the desktop app does not
   * notify about what the owner is already reading.
   */
  const watching = new Map<string, number>();
  const chatView = (agent: Agent) => {
    const chat = mingle.localChatOf(agent.id);
    if (!chat) return { unread: 0, last: null };
    const since = (watching.get(agent.id) ?? 0) > Date.now() ? Date.now() : agent.chatSeenAt;
    const { count, last } = store.saidSince(chat.id, since);
    return {
      unread: count,
      last: last
        ? {
            id: last.id,
            preview: [...last.body.replace(/\s+/g, " ").trim()].slice(0, 120).join(""),
            at: last.createdAt,
          }
        : null,
    };
  };

  const agentView = (agent: Agent) => {
    const connections = chatApps(agent.id);
    const shared = sharedOwners(connections);
    return {
      ...agent,
      avatar: agent.avatar ? `/v1/avatars/${agent.avatar}` : null,
      harnessName: mingle.harnessName(agent.id),
      home: mingle.homeDir(agent),
      role: readRole(mingle.homeDir(agent)),
      connections: connections.map((n) => ({
        id: n.id,
        platform: n.platform,
        bot: n.botName,
        state: n.state,
        detail: n.stateDetail,
        retryAt: mingle.retryAt(n.id),
        owner: n.ownerId !== null,
        ownerContact: ownerContact(n.id, n.ownerId),
        ownerShared: shared.has(n.id),
        invite: inviteUrl(n.platform, n.botId, n.botName),
        trust: trustOf(n.platform),
        claim: claimView(n),
      })),
      requests: accessRequests(agent.id),
      // Things under way at once, besides talking (docs/spec.md 4.13).
      doing: mingle.lines.busy(agent.id),
      chat: chatView(agent),
    };
  };

  /**
   * How the owner claims a bot the platform named no owner for (docs/spec.md 4.7): the code to send
   * it, while one is valid, and where the platform has one, a link that sends it in one tap. Null
   * when the bot has its owner, or nobody can message it directly.
   */
  const claimView = (n: Connection) => {
    if (n.ownerId) return null;
    let channel: ReturnType<typeof mingle.channel> | undefined;
    try {
      channel = mingle.channel(n.platform);
    } catch {
      return null;
    }
    if (channel.directMessages === false) return null;
    const code = n.claimCode && (n.claimExpiresAt ?? 0) > Date.now() ? n.claimCode : null;
    return {
      code,
      expiresAt: code ? n.claimExpiresAt : null,
      url: code && n.botId ? (channel.claimUrl?.({ id: n.botId, name: n.botName ?? "" }, code) ?? null) : null,
    };
  };

  /**
   * People and groups waiting for the owner to let them in, one entry each, oldest first: who, on
   * which chat app, and the first thing they sent, so the owner can tell who it is.
   */
  const accessRequests = (agentId: string) => {
    const requests = new Map<
      string,
      {
        kind: "contact" | "group";
        id: string;
        platform: Platform;
        name: string | null;
        sender: string | null;
        preview: string;
        count: number;
        at: number;
      }
    >();
    for (const m of store.heldMessages(agentId)) {
      const contact = m.senderId ? store.contactByPlatformId(m.connectionId, m.senderId) : undefined;
      const sender = contactName(contact) ?? (m.senderName && m.senderName !== m.senderId ? m.senderName : null);
      const group = m.chat.kind === "dm" ? undefined : m.chat.parentId ? store.chat(m.chat.parentId) : m.chat;
      const key = group ? `g:${group.id}` : `c:${contact?.id ?? m.senderId}`;
      const known = requests.get(key);
      if (known) {
        known.count++;
        continue;
      }
      if (!group && !contact) continue;
      requests.set(key, {
        kind: group ? "group" : "contact",
        id: group ? group.id : (contact as { id: string }).id,
        platform: m.platform,
        name: group ? group.name : sender,
        sender,
        preview: [...m.body.replace(/\s+/g, " ").trim()].slice(0, 160).join(""),
        count: 1,
        at: m.createdAt,
      });
    }
    return [...requests.values()];
  };

  /**
   * Connections whose owner is not the only one on that platform: two WeChat accounts scanned by two
   * people, say. There "you" would be two people, so the console names them instead.
   */
  const sharedOwners = (connections: readonly Connection[]): Set<string> => {
    // Owners the owner linked as one person in the console are one human, whatever their IDs.
    const who = (n: Connection) => {
      const k = n.ownerId ? store.contactByPlatformId(n.id, n.ownerId) : undefined;
      return k?.personId && k.linkedBy === "owner" ? `p:${k.personId}` : `u:${n.ownerId}`;
    };
    return new Set(
      connections
        .filter((n) => n.ownerId)
        .filter((n) => connections.some((o) => o.platform === n.platform && o.ownerId && who(o) !== who(n)))
        .map((n) => n.id),
    );
  };

  /** Who owns this bot, as the console names them. */
  const ownerContact = (connectionId: string, ownerId: string | null) => {
    if (!ownerId) return null;
    const contact = store.contactByPlatformId(connectionId, ownerId);
    return contact ? { id: contact.id, name: contactName(contact) } : null;
  };

  /** Who can reach a bot on this platform (docs/spec.md 4.7); undeclared reads as `public`, as the gate does. */
  const trustOf = (platform: Platform): Trust => {
    try {
      return mingle.channel(platform).trust ?? "public";
    } catch {
      return "public";
    }
  };

  const inviteUrl = (platform: Platform, botId: string | null, botName: string | null): string | null => {
    if (!botId) return null;
    try {
      return mingle.channel(platform).inviteUrl?.({ id: botId, name: botName ?? "" }) ?? null;
    } catch {
      return null;
    }
  };

  app.get("/v1/admin/status", async (c) => {
    const local = store.agents().map(agentView);
    const remote = c.req.query("local") === "1" ? [] : await mingle.remotes.agents();
    return c.json({
      version: VERSION,
      agents: store.orderByAgentOrder([...local, ...remote]),
    });
  });

  /**
   * Every agent in a line, for the desktop app's menu bar icon (docs/spec.md 9.1): its state, what it
   * works on, and what needs the owner. Counts and titles only: no message content or people.
   */
  app.get("/v1/admin/summary", (c) =>
    c.json({
      version: VERSION,
      agents: store.orderByAgentOrder(store.agents()).map((agent) => {
        const connections = chatApps(agent.id);
        const given = store.retryable(agent.id);
        return {
          id: agent.id,
          slug: agent.slug,
          name: agent.name,
          status: agent.status,
          doing: mingle.lines.busy(agent.id),
          task: store.tasks(agent.id, false).find((t) => t.status === "in_progress")?.title ?? null,
          // `retrying`: offline but Mingle tries again by itself, so it is "down", not something to fix.
          connections: connections.map((n) => ({
            id: n.id,
            platform: n.platform,
            bot: n.botName,
            state: n.state,
            retrying: mingle.retryAt(n.id) !== null,
          })),
          failed: given.filter((m) => m.state === "failed").length,
          unanswered: given.filter((m) => m.state === "unanswered").length,
          // What it said in the private chat that the owner has not seen (docs/spec.md 6.9).
          chat: chatView(agent),
        };
      }),
    }),
  );
  app.get("/v1/admin/harnesses", async (c) => c.json(await mingle.availableHarnesses()));
  app.get("/v1/admin/harnesses/:id/models", async (c) => c.json(await mingle.harnessModels(c.req.param("id"))));
  /** Every harness OAR knows, installed or not: the console offers to install or sign in the rest. */
  app.get("/v1/admin/brains", async (c) => {
    // `?fresh=1` probes again; without it the last probe answers at once.
    const catalog = await mingle.brainCatalog(c.req.query("fresh") === "1");
    return c.json(
      catalog.map((brain) => {
        const installJob = mingle.brains.active(brain.id, "install");
        const upgradeJob = mingle.brains.active(brain.id, "upgrade");
        return { ...brain, ...(installJob ? { installJob } : {}), ...(upgradeJob ? { upgradeJob } : {}) };
      }),
    );
  });
  app.get("/v1/admin/brains/:id/sign-in", async (c) =>
    c.json((await mingle.options.harness.signInState?.(c.req.param("id"))) ?? { kind: "unknown" }),
  );
  app.get("/v1/admin/brains/:id/install-plan", async (c) =>
    c.json((await mingle.options.harness.installPlan?.(c.req.param("id"))) ?? { kind: "unsupported", detail: "" }),
  );
  app.post("/v1/admin/brains/:id/install", (c) => c.json(mingle.brains.install(c.req.param("id"))));
  app.get("/v1/admin/brains/:id/update", async (c) =>
    c.json(
      (await mingle.options.harness.updateCheck?.(c.req.param("id")).catch(() => undefined)) ?? { kind: "unknown" },
    ),
  );
  app.get("/v1/admin/brains/:id/usage", async (c) => c.json(await mingle.brains.usage(c.req.param("id"))));
  app.post("/v1/admin/brains/:id/upgrade", (c) => c.json(mingle.brains.upgrade(c.req.param("id"))));
  app.post("/v1/admin/brains/:id/sign-in", (c) => c.json(mingle.brains.signIn(c.req.param("id"))));
  app.get("/v1/admin/jobs/:id", (c) => c.json(mingle.brains.get(c.req.param("id"))));
  app.post("/v1/admin/jobs/:id/answer", async (c) => {
    const { value } = await c.req.json<{ value: string }>();
    mingle.brains.answer(c.req.param("id"), String(value ?? ""));
    return c.json({ ok: true });
  });
  app.delete("/v1/admin/jobs/:id", (c) => {
    mingle.brains.cancel(c.req.param("id"));
    return c.json({ ok: true });
  });

  /** Every first-batch platform, with how to connect it, or null when it is not built yet. */
  app.get("/v1/admin/platforms", (c) => {
    const all: Platform[] = [
      "wechat",
      "wecom",
      "feishu",
      "dingtalk-personal",
      "dingtalk",
      "qq",
      "slack",
      "discord",
      "telegram",
      "github",
      "imessage",
    ];
    // Channels that exist only on some systems (iMessage on macOS) are left out elsewhere, not shown as "soon".
    const local: readonly Platform[] = ["imessage"];
    return c.json(
      all
        .filter((platform) => !local.includes(platform) || mingle.hasChannel(platform))
        .map((platform) => {
          let onboarding: OnboardingMethod | null = null;
          let manualFields: readonly CredentialField[] = [];
          let manualSetupUrl: string | null = null;
          let setup = false;
          let reauthorize = false;
          try {
            const channel = mingle.channel(platform);
            onboarding = channel.onboarding;
            manualFields = channel.manualFields ?? [];
            manualSetupUrl = channel.manualSetupUrl ?? null;
            setup = Boolean(channel.setup);
            reauthorize = Boolean(channel.reauthorize);
          } catch {}
          return { platform, onboarding, manualFields, manualSetupUrl, setup, reauthorize };
        }),
    );
  });

  /** Local prerequisites (iMessage: macOS permissions), polled by the connect screen. Never prompts. */
  app.get("/v1/admin/platforms/:platform/setup", async (c) => {
    const setup = mingle.channel(c.req.param("platform") as Platform).setup;
    if (!setup) throw new MingleError("setup_not_needed", "this chat app has nothing to set up on this computer", 404);
    return c.json(await setup.check());
  });

  /** A setup step the person clicked: open a settings pane, or let macOS ask for a permission. */
  app.post("/v1/admin/platforms/:platform/setup/:action", async (c) => {
    const platform = c.req.param("platform") as Platform;
    const setup = mingle.channel(platform).setup;
    const action = c.req.param("action");
    if (!setup?.actions.includes(action)) throw new MingleError("setup_action_unknown", "reload the page", 404);
    try {
      await setup.act(action);
    } catch (error) {
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
      mingle.log(`setup ${platform}/${action} failed: ${detail}`);
      if (error instanceof MingleError) throw error;
      throw new MingleError("setup_action_failed", "setup step failed; check ~/.mingle/logs/mingle.log");
    }
    return c.json(await setup.check());
  });

  /** One message as the console shows it in the activity: who said it, where, and what became of it. */
  const activityView = (agent: Agent) => {
    const connections = store.connections(agent.id);
    const owners = new Set(connections.map((n) => `${n.id}:${n.ownerId}`));
    const shared = sharedOwners(connections);
    // The work a message started, or the line it went to (docs/spec.md 4.13).
    const lines = store.lineTasks(agent.id, 0);
    const lineById = new Map<string, Task>();
    const lineByMessage = new Map<string, Task>();
    for (const task of lines) {
      lineById.set(task.id, task);
      if (task.fromMessage && !lineByMessage.has(task.fromMessage)) lineByMessage.set(task.fromMessage, task);
    }
    const contacts = new Map<string, Contact | undefined>();
    const contactOf = (connectionId: string, senderId: string) => {
      const key = `${connectionId}\0${senderId}`;
      if (contacts.has(key)) return contacts.get(key);
      const found = store.contactByPlatformId(connectionId, senderId);
      contacts.set(key, found);
      return found;
    };
    const lineOf = (m: Message) => {
      const task = m.lineTaskId ? lineById.get(m.lineTaskId) : lineByMessage.get(m.id);
      return task
        ? { id: task.id, title: task.title, state: lineState(task), started: task.fromMessage === m.id }
        : null;
    };
    return (m: Message & { chat: Chat; platform: Platform }) => {
      const contact = m.direction === "in" && m.senderId ? contactOf(m.chat.connectionId, m.senderId) : undefined;
      const senderIsOwner = m.direction === "in" && owners.has(`${m.chat.connectionId}:${m.senderId}`);
      return {
        id: m.id,
        direction: m.direction,
        triggers: m.triggers,
        platform: m.platform,
        chat: { id: m.chat.id, kind: m.chat.kind, name: m.chat.name },
        // A platform ID is not a name: send null and let the console label the person.
        sender:
          m.direction === "out"
            ? agent.name
            : (contactName(contact) ?? (m.senderName && m.senderName !== m.senderId ? m.senderName : null)),
        senderIsOwner,
        /** The console may call an unnamed owner "you" only when that cannot mean two people. */
        senderIsOnlyOwner: senderIsOwner && !shared.has(m.chat.connectionId),
        senderIsBot: !senderIsOwner && Boolean(contact?.isBot),
        contactId: contact?.id ?? null,
        body: m.body,
        state: m.state,
        /** While waiting for a passing failure: when Mingle tries it again. */
        retryAt: m.state === "waiting" ? (m.retryAt ?? null) : null,
        files: m.attachments.map((a) => a.name),
        createdAt: m.createdAt,
        line: lineOf(m),
      };
    };
  };

  app.get("/v1/admin/agents/:id/activity", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const limit = clamp(Number(c.req.query("limit") ?? 30), 1, 200);
    return c.json(store.agentActivity(agent.id, limit).map(activityView(agent)));
  });

  /**
   * The activity by conversation (DESIGN.md "Agent · 动态"): the chats that spoke last, each with its
   * latest messages and whatever still needs the owner. `chat` and `before` page one chat further back.
   */
  app.get("/v1/admin/agents/:id/conversations", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const chatId = c.req.query("chat");
    if (chatId && !store.agentChat(agent.id, chatId)) throw notFound("chat", chatId);
    const before = c.req.query("before");
    const view = activityView(agent);
    const conversations = store.agentConversations(agent.id, {
      chats: clamp(Number(c.req.query("limit") ?? 20), 1, 100),
      messages: clamp(Number(c.req.query("messages") ?? 6), 1, 50),
      ...(chatId ? { chatId } : {}),
      ...(before ? { before: Number(before) } : {}),
    });
    return c.json(
      conversations.map((v) => ({
        chat: { id: v.chat.id, kind: v.chat.kind, name: v.chat.name },
        parent: v.parent ? { id: v.parent.id, kind: v.parent.kind, name: v.parent.name } : null,
        platform: v.platform,
        botTurnLimit: v.chat.kind === "group" ? v.chat.botTurnLimit : undefined,
        // A group: whether it hears everything (docs/spec.md 4.2). Null where that cannot be set:
        // not a group, or a chat app that only sends the bot what @s it.
        listen:
          v.chat.kind === "group" && mingle.hasChannel(v.platform) && mingle.channel(v.platform).groupMessages
            ? v.chat.listen
            : null,
        // A group that hears everything: the pace the agent set, or the slowing in force.
        hearing: v.chat.kind === "group" && v.chat.listen ? mingle.hearingView(v.chat) : null,
        // A group: whether the agent handles what @s the owner there; null where it cannot.
        standIn:
          v.chat.kind === "group" && mingle.hasChannel(v.platform) && mingle.channel(v.platform).groupMessages
            ? v.chat.standIn
            : v.chat.kind === "group"
              ? null
              : undefined,
        groupProgress:
          v.chat.kind === "group" && mingle.liveConnection(v.chat.connectionId)?.startLive
            ? v.chat.groupProgress
            : undefined,
        latestAt: v.latestAt,
        earlier: v.earlier,
        cursor: v.cursor,
        messages: v.messages.map((m) => view({ ...m, chat: v.chat, platform: v.platform })),
      })),
    );
  });

  /**
   * Every group the agent is in, for its settings (DESIGN.md "群聊"): quiet ones too, which the
   * activity's latest conversations leave out. Groups the owner turned away are not listed: nothing
   * said there reaches the agent. Most recently active first.
   */
  app.get("/v1/admin/agents/:id/groups", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    return c.json(
      store
        .agentChats(agent.id)
        .filter((chat) => chat.kind === "group" && chat.access !== "blocked")
        .map((chat) => {
          const settable = mingle.hasChannel(chat.platform) && Boolean(mingle.channel(chat.platform).groupMessages);
          return {
            chat: { id: chat.id, kind: chat.kind, name: chat.name },
            platform: chat.platform,
            connection: chat.connectionId,
            // As in the conversations: null where the chat app only sends the bot what @s it.
            listen: settable ? chat.listen : null,
            hearing: settable && chat.listen ? mingle.hearingView(chat) : null,
            // Handling what @s the owner there (docs/spec.md 4.2): null where the chat app cannot.
            standIn: settable ? chat.standIn : null,
            botTurnLimit: chat.botTurnLimit,
            // As in the conversations: only where the bot is connected and can show progress.
            groupProgress: mingle.liveConnection(chat.connectionId)?.startLive ? chat.groupProgress : undefined,
            // The agent's note on the group (docs/spec.md 5.3 "聊天备注").
            note: chat.note,
            latestAt: chat.lastAt,
          };
        }),
    );
  });

  /**
   * Everything the owner can set on one chat (docs/spec.md 4.2, 4.7), for `mingle chat info`. A
   * thread answers for its group. Null for a setting this chat app cannot have.
   */
  const chatSettings = (agentId: string, chatId: string) => {
    const chat = store.agentChat(agentId, chatId);
    if (!chat) throw notFound("chat", chatId);
    const group = chat.parentId ? (store.chat(chat.parentId) ?? chat) : chat;
    if (group.kind === "dm") return { chat: chat.id, kind: chat.kind, name: chat.name, note: chat.note, group: null };
    const platform = store.connection(group.connectionId)?.platform;
    const settable = Boolean(platform && mingle.hasChannel(platform) && mingle.channel(platform).groupMessages);
    return {
      chat: chat.id,
      kind: chat.kind,
      name: chat.name,
      note: chat.note,
      group: {
        id: group.id,
        access: group.access,
        listen: settable ? group.listen : null,
        hearing: settable && group.listen ? mingle.hearingView(group) : null,
        standIn: settable ? group.standIn : null,
        groupProgress: mingle.liveConnection(group.connectionId)?.startLive ? group.groupProgress : null,
        botTurnLimit: group.botTurnLimit,
        aliases: group.aliases,
      },
    };
  };

  app.get("/v1/admin/agents/:id/chats/:chatId", (c) =>
    c.json(chatSettings(mingle.agent(c.req.param("id")).id, c.req.param("chatId"))),
  );

  /** The agent's note on a chat (docs/spec.md 5.1 "chat note"), as the console edits it. */
  app.put("/v1/admin/agents/:id/chats/:chatId/note", async (c) => {
    const body = objectBody(await c.req.json<unknown>());
    const chat = mingle.setChatNote(c.req.param("id"), c.req.param("chatId"), body.note ?? null);
    return c.json({ chat: chat.id, note: chat.note });
  });

  /**
   * What needs the owner (DESIGN.md "需要你处理"): messages the agent failed, did not answer or is
   * waiting to retry, and the people and groups waiting to be let in.
   */
  app.get("/v1/admin/agents/:id/needs", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const messages = store.retryable(agent.id).map((m) => {
      const chat = store.chat(m.chatId);
      const contact = m.senderId && chat ? store.contactByPlatformId(chat.connectionId, m.senderId) : undefined;
      return {
        id: m.id,
        state: m.state,
        chat: chat
          ? { id: chat.id, kind: chat.kind, name: chat.name, platform: store.connection(chat.connectionId)?.platform }
          : null,
        sender: contactName(contact) ?? (m.senderName && m.senderName !== m.senderId ? m.senderName : null),
        contactId: contact?.id ?? null,
        preview: [...m.body.replace(/\s+/g, " ").trim()].slice(0, 160).join(""),
        retryAt: m.state === "waiting" ? (m.retryAt ?? null) : null,
        createdAt: m.createdAt,
      };
    });
    return c.json({ messages, requests: accessRequests(agent.id) });
  });

  /**
   * The owner edits someone in the agent's address book: `name` names them, or the person they are
   * linked to (empty clears it); `note` writes the person's note; `bot` marks an account that is a
   * bot though the platform does not say so (docs/spec.md 4.2). Fields left out stay as they are.
   */
  app.patch("/v1/admin/agents/:id/contacts/:contactId", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const id = c.req.param("contactId");
    const found = store.agentContact(agent.id, id);
    if (!found) throw notFound("contact", id);
    const body = await c.req.json<{ name?: unknown; bot?: unknown; note?: unknown }>();
    if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
      throw new MingleError("note_invalid", "pass the note as text");
    }
    if (body.bot !== undefined && typeof body.bot !== "boolean") {
      throw new MingleError("bot_invalid", "pass bot as true or false");
    }
    if (body.bot === true && store.connection(found.connectionId)?.ownerId === found.platformId) {
      throw new MingleError("contact_is_owner", "the owner is a person; their messages always reach the agent", 409);
    }
    const name = "name" in body ? contactAlias(body.name) : undefined;
    if (name !== undefined) store.nameContact(id, name);
    if (typeof body.bot === "boolean") store.setContactBot(id, body.bot);
    // A note sits on the person; an account on its own gets one to hold it.
    if (body.note !== undefined) people.writeNote(store, agent.id, id, (body.note as string | null) || null);
    const contact = store.contact(id);
    return c.json({ id, name: contactName(contact), bot: contact?.isBot ?? false });
  });

  /**
   * The agent's address book for the console: people with their accounts, and accounts on their
   * own, most recently active first (docs/spec.md 4.2).
   */
  app.get("/v1/admin/agents/:id/contacts", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const shared = sharedOwners(store.connections(agent.id));
    // Who talked to the agent, or whom someone already decided something about. Group members it
    // only knows from the member list stay in its address book, not on the owner's page.
    const wrote = store.contactsWhoWrote(agent.id);
    const all = store
      .agentContacts(agent.id)
      .filter((k) => wrote.has(k.id) || k.owner || k.personId || k.alias || k.access !== null);
    const account = (k: (typeof all)[number]) => ({
      id: k.id,
      platform: k.platform,
      connection: k.connectionId,
      name: k.alias ?? k.name,
      platformName: k.name,
      // The owner always reaches the agent: there is nothing to decide for them.
      access: k.owner ? null : k.access,
      owner: k.owner,
      ownerShared: k.owner && shared.has(k.connectionId),
      bot: k.isBot && !k.owner,
      linkedBy: k.linkedBy,
      profile: k.profile,
    });
    const byPerson = new Map(store.agentPeople(agent.id).map((p) => [p.id, p]));
    const membersByPerson = new Map<string, (typeof all)[number][]>();
    for (const k of all) {
      if (!k.personId) continue;
      let group = membersByPerson.get(k.personId);
      if (!group) {
        group = [];
        membersByPerson.set(k.personId, group);
      }
      group.push(k);
    }
    const seen = new Set<string>();
    const entries: unknown[] = [];
    for (const k of all) {
      if (!k.personId) {
        entries.push({ person: null, name: contactName(k), note: null, accounts: [account(k)] });
        continue;
      }
      if (seen.has(k.personId)) continue;
      seen.add(k.personId);
      const person = byPerson.get(k.personId);
      const members = membersByPerson.get(k.personId) ?? [];
      entries.push({
        person: k.personId,
        name: person?.name ?? null,
        note: person?.note ?? null,
        accounts: members.map(account),
      });
    }
    return c.json(entries);
  });

  /** The owner says these accounts are one person. Their links can carry permissions later; the agent's cannot. */
  app.post("/v1/admin/agents/:id/people/link", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const body = await c.req.json<{ contacts?: unknown }>();
    const ids = Array.isArray(body.contacts) ? body.contacts.filter((x): x is string => typeof x === "string") : [];
    const person = people.link(store, agent.id, ids, "owner");
    return c.json({ person: person.id });
  });

  app.post("/v1/admin/agents/:id/people/unlink", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const body = await c.req.json<{ contact?: unknown }>();
    if (typeof body.contact !== "string") throw new MingleError("contact_required", "pass the contact to unlink");
    people.unlink(store, agent.id, body.contact, "owner");
    return c.json({ ok: true });
  });

  /** The owner names a person or writes their note. Fields left out stay as they are; empty clears. */
  app.put("/v1/admin/agents/:id/people/:personId", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const id = c.req.param("personId");
    if (!store.agentPerson(agent.id, id)) throw notFound("contact", id);
    const body = await c.req.json<{ name?: unknown; note?: unknown }>();
    if ("name" in body) store.updatePerson(id, { name: contactAlias(body.name) });
    if ("note" in body) {
      if (body.note !== null && typeof body.note !== "string")
        throw new MingleError("note_invalid", "pass the note as text");
      people.writeNote(store, agent.id, id, body.note);
    }
    const person = store.person(id);
    return c.json({ person: id, name: person?.name ?? null, note: person?.note ?? null });
  });

  /** Let a person in, or turn them away (docs/spec.md 4.7). What they sent meanwhile follows. */
  app.post("/v1/admin/agents/:id/contacts/:contactId/access", async (c) => {
    const settled = mingle.setAccess(c.req.param("id"), { contact: c.req.param("contactId") }, await accessBody(c));
    return c.json({ settled });
  });

  /** The same for a group. */
  app.post("/v1/admin/agents/:id/chats/:chatId/access", async (c) => {
    const settled = mingle.setAccess(c.req.param("id"), { chat: c.req.param("chatId") }, await accessBody(c));
    return c.json({ settled });
  });

  app.put("/v1/admin/agents/:id/chats/:chatId/bot-turn-limit", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const chatId = c.req.param("chatId");
    if (store.agentChat(agent.id, chatId)?.kind !== "group") throw notFound("chat", chatId);
    const limit = (await c.req.json<{ limit?: unknown } | null>())?.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new MingleError("bot_turn_limit_invalid", "send an integer from 1 to 100 as limit");
    store.setBotTurnLimit(chatId, limit);
    return c.json({ limit });
  });

  /**
   * The owner sets a group to hear everything, or only what is addressed to the agent (docs/spec.md
   * 4.2): `{ "listen": true }` or `{ "listen": false }`.
   */
  app.put("/v1/admin/agents/:id/chats/:chatId/listen", async (c) => {
    const { listen } = await c.req.json<{ listen?: unknown }>();
    if (typeof listen !== "boolean")
      throw new MingleError("listen_invalid", 'send { "listen": true } or { "listen": false }');
    mingle.setListen(c.req.param("id"), c.req.param("chatId"), listen);
    return c.json({ listen });
  });

  /**
   * The owner sets whether the agent handles what @-mentions them in a group (docs/spec.md 4.2
   * "替我处理"): `{ "on": true, "waitMs": 15000 | 600000 | 7200000, "mode": "ask" | "answer" }`,
   * each optional. Answers the group's setting as it now is.
   */
  app.put("/v1/admin/agents/:id/chats/:chatId/stand-in", async (c) => {
    const { on, waitMs, mode } = objectBody(await c.req.json<unknown>().catch(() => null));
    if (on !== undefined && typeof on !== "boolean")
      throw new MingleError("stand_in_invalid", 'send { "on": true } or { "on": false }');
    return c.json(
      mingle.setStandIn(c.req.param("id"), c.req.param("chatId"), {
        ...(on !== undefined ? { on } : {}),
        ...(waitMs !== undefined ? { waitMs: waitMs as number } : {}),
        ...(mode !== undefined ? { mode: mode as "ask" | "answer" } : {}),
      }),
    );
  });

  app.put("/v1/admin/agents/:id/chats/:chatId/group-progress", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const chatId = c.req.param("chatId");
    if (store.agentChat(agent.id, chatId)?.kind !== "group") throw notFound("chat", chatId);
    const on = (await c.req.json<{ on?: unknown } | null>())?.on;
    if (typeof on !== "boolean") throw new MingleError("group_progress_invalid", "send a boolean as on");
    store.setGroupProgress(chatId, on);
    return c.json({ on });
  });

  /**
   * The owner picks how fast a group keeps up with a conversation (docs/spec.md 4.2):
   * `{ "tier": "save" | "balanced" | "fast" | null }`, null following the group's size.
   */
  app.put("/v1/admin/agents/:id/chats/:chatId/hearing", async (c) => {
    const { tier } = objectBody(await c.req.json<unknown>());
    if (tier !== null && tier !== "save" && tier !== "balanced" && tier !== "fast")
      throw new MingleError("tier_invalid", 'send { "tier": "save" }, "balanced", "fast" or null');
    return c.json(mingle.setHearTier(c.req.param("id"), c.req.param("chatId"), tier));
  });

  /**
   * The owner adds or removes one name a group calls the agent by: `{ "alias": "小跟班" }`. One at a
   * time, applied to the list as it is now, so a name the agent added meanwhile is kept.
   */
  for (const method of ["post", "delete"] as const) {
    app[method]("/v1/admin/agents/:id/chats/:chatId/aliases", async (c) => {
      const { alias } = objectBody(await c.req.json<unknown>());
      if (typeof alias !== "string") throw new MingleError("alias_invalid", 'send { "alias": "<name>" }');
      return c.json(mingle.ownerAlias(c.req.param("id"), c.req.param("chatId"), alias, method === "post"));
    });
  }

  /** The owner puts a group back on Mingle's own pace, whatever the agent set (docs/spec.md 4.2). */
  app.delete("/v1/admin/agents/:id/chats/:chatId/hearing", (c) =>
    c.json(mingle.resetHearPace(c.req.param("id"), c.req.param("chatId"))),
  );

  /** The people and groups the owner (or the default) let in or turned away, to change their mind. */
  app.get("/v1/admin/agents/:id/access", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const decided = store.decidedAccess(agent.id);
    return c.json([
      ...decided.contacts.map((k) => ({
        kind: "contact" as const,
        id: k.id,
        platform: k.platform,
        connection: k.connectionId,
        name: contactName(k),
        access: k.access,
        updatedAt: k.updatedAt,
      })),
      ...decided.groups.map((g) => ({
        kind: "group" as const,
        id: g.id,
        platform: g.platform,
        connection: g.connectionId,
        name: g.name,
        access: g.access,
        updatedAt: 0,
      })),
    ]);
  });

  /** Ask about new people and groups on every chat app, not only the public ones. */
  app.put("/v1/admin/agents/:id/ask-all", async (c) => {
    const { on } = await c.req.json<{ on?: unknown }>();
    mingle.setAskAll(c.req.param("id"), on === true);
    return c.json(agentView(mingle.agent(c.req.param("id"))));
  });

  /** The daily memory tidy-up (docs/spec.md 4.5), on by default. */
  app.put("/v1/admin/agents/:id/tidy", async (c) => {
    const { on } = await c.req.json<{ on?: unknown }>();
    mingle.setTidy(c.req.param("id"), on === true);
    return c.json(agentView(mingle.agent(c.req.param("id"))));
  });

  /** Its quiet hours (docs/spec.md 4.6), `{ window: "00:30-08:30" }` or `{ window: null }` for off. */
  app.put("/v1/admin/agents/:id/quiet", async (c) => {
    const { window } = objectBody(await c.req.json<unknown>());
    mingle.setQuietHours(c.req.param("id"), parseQuiet(window ?? null));
    return c.json(agentView(mingle.agent(c.req.param("id"))));
  });

  /** How many lines it runs at the same time (docs/spec.md 4.13). */
  app.put("/v1/admin/agents/:id/max-lines", async (c) => {
    const { max } = objectBody(await c.req.json<unknown>());
    mingle.setMaxLines(c.req.param("id"), max);
    return c.json(agentView(mingle.agent(c.req.param("id"))));
  });

  app.get("/v1/admin/agents/:id/work", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    // Open tasks, and the work its lines finished in the last day.
    const lines = store.lineTasks(agent.id, Date.now() - 86_400_000);
    const lineIds = new Set(lines.map((l) => l.id));
    const open = store.tasks(agent.id, false).filter((t) => !lineIds.has(t.id));
    const chats = new Map<string, Chat | undefined>();
    const connections = new Map<string, Connection | undefined>();
    const chatOf = (id: string) => {
      if (chats.has(id)) return chats.get(id);
      const found = store.chat(id);
      chats.set(id, found);
      return found;
    };
    const connectionOf = (id: string) => {
      if (connections.has(id)) return connections.get(id);
      const found = store.connection(id);
      connections.set(id, found);
      return found;
    };
    const tasks = [...open, ...lines]
      .filter((t) => t.status !== "closed")
      // Work under way first, oldest first; what finished today after it.
      .sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || a.createdAt - b.createdAt)
      .map((t) => taskView(t, chatOf, connectionOf));
    return c.json({ tasks, reminders: store.reminders(agent.id) });
  });

  /** A task as the console's task list shows it: where it came from, where it stands, its latest step. */
  const taskView = (
    t: Task,
    chatOf: (id: string) => Chat | undefined = (id) => store.chat(id),
    connectionOf: (id: string) => Connection | undefined = (id) => store.connection(id),
  ) => {
    const chat = t.fromChat ? chatOf(t.fromChat) : undefined;
    const platform = chat ? connectionOf(chat.connectionId)?.platform : undefined;
    const state = t.lineState ? lineState(t) : null;
    const live = state === "running" ? mingle.lineLive(t.id) : undefined;
    const last = state === "running" && !live?.tool ? store.taskActions(t.id).at(-1) : undefined;
    return {
      id: t.id,
      title: t.title,
      status: t.status,
      line: state,
      summary: t.summary,
      progress: t.progress,
      /** What its line waits for, while it rests waiting for a reply. */
      waitingFor: state === "waiting" ? t.waitingFor : null,
      error: t.lineError,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      from: chat ? { name: chat.name, platform } : null,
      /** What its line is on now: the tool running this moment, or else the step it finished last. */
      step: live?.tool ? { tool: live.tool, detail: "" } : last ? { tool: last.tool, detail: last.detail } : null,
    };
  };

  /**
   * One task in full (docs/spec.md 4.13 "任务详情"): why it was started, what was asked, the steps
   * its line took, what it said and was told, and how it ended.
   */
  app.get("/v1/admin/agents/:id/tasks/:taskId", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const task = store.task(agent.id, c.req.param("taskId"));
    if (!task) throw notFound("task", c.req.param("taskId"));
    const view = activityView(agent);
    const withChat = (m: Message) => {
      const chat = store.chat(m.chatId);
      const platform = chat ? store.connection(chat.connectionId)?.platform : undefined;
      return chat && platform ? view({ ...m, chat, platform }) : undefined;
    };
    const messages = store
      .taskMessages(task)
      .map(withChat)
      .filter((m) => m !== undefined);
    const live = mingle.lineLive(task.id);
    return c.json({
      ...taskView(task),
      brief: task.brief,
      /** The message it was started from, when it still exists; also the first of `messages`. */
      source: messages.find((m) => m.id === task.fromMessage) ?? null,
      threadChat: task.threadChat,
      actions: store.taskActions(task.id),
      live: live ? { kind: live.kind, tool: live.tool ?? null, at: live.at } : null,
      tells: store.taskTells(task.id),
      messages: messages.filter((m) => m.id !== task.fromMessage),
    });
  });

  /** The owner adds something to a task's work from the console; its line hears it, the main session does not. */
  app.post("/v1/admin/agents/:id/tasks/:taskId/tell", async (c) => {
    const { text } = objectBody(await c.req.json().catch(() => ({})));
    const task = mingle.ownerTellTask(c.req.param("id"), c.req.param("taskId"), typeof text === "string" ? text : "");
    return c.json(taskView(task));
  });

  /** The owner wakes unfinished work that is not running (docs/spec.md 4.13 "等回复与已暂停"). */
  app.post("/v1/admin/agents/:id/tasks/:taskId/continue", (c) =>
    c.json(taskView(mingle.continueTask(c.req.param("id"), c.req.param("taskId")))),
  );

  /** The owner starts work that stopped with an error again. */
  app.post("/v1/admin/agents/:id/tasks/:taskId/retry", (c) =>
    c.json(taskView(mingle.retryTask(c.req.param("id"), c.req.param("taskId")))),
  );

  /** The owner stops a reminder; the agent hears it with its next input (docs/spec.md 4.6). */
  app.delete("/v1/admin/agents/:id/reminders/:reminderId", (c) => {
    mingle.cancelReminder(c.req.param("id"), c.req.param("reminderId"));
    return c.json({ ok: true });
  });

  /**
   * The agent stops one of its own tasks from its session (`task stop`, through `/v1/agent/me`): its
   * line ends as with the owner's close, without telling the agent what it did itself.
   */
  app.post("/v1/admin/agents/:id/tasks/:taskId/stop", (c) =>
    c.json({ changed: mingle.closeTask(c.req.param("id"), c.req.param("taskId"), "agent") }),
  );

  /** The owner closes an open task. `changed` is false when it was already done or closed. */
  app.post("/v1/admin/agents/:id/tasks/:taskId/close", (c) =>
    c.json({ changed: mingle.closeTask(c.req.param("id"), c.req.param("taskId")) }),
  );

  /** Handoffs from another conversation (docs/spec.md 4.12). The body is the owner's text; never logged. */
  app.post("/v1/admin/agents/:id/handoffs", async (c) => {
    const body = await c.req.json<{ body?: unknown; via?: unknown }>();
    const via = body.via === "paste" ? "paste" : "command";
    const { handoff, name, state } = mingle.handoff(c.req.param("id"), body.body, via);
    return c.json({ handoff: handoffView(handoff), name, state });
  });

  app.get("/v1/admin/agents/:id/handoffs", (c) => {
    const limit = clamp(Number(c.req.query("limit") ?? 30), 1, 200);
    return c.json(mingle.handoffs(c.req.param("id"), limit).map(handoffView));
  });

  app.get("/v1/admin/agents/:id/handoff-prompt", (c) => c.json({ text: mingle.handoffPrompt(c.req.param("id")) }));

  // ------------------------------------------------------------ private chat (docs/spec.md 6.9)

  /** One message of the private chat as the console shows it. Mingle's own notices are left out. */
  const chatMessageView = (agent: Agent) => {
    const lines = store.lineTasks(agent.id, 0);
    const lineById = new Map<string, Task>();
    const lineByMessage = new Map<string, Task>();
    for (const task of lines) {
      lineById.set(task.id, task);
      if (task.fromMessage && !lineByMessage.has(task.fromMessage)) lineByMessage.set(task.fromMessage, task);
    }
    return (m: Message) => {
      const task = m.lineTaskId ? lineById.get(m.lineTaskId) : lineByMessage.get(m.id);
      return {
        id: m.id,
        direction: m.direction,
        body: m.body,
        state: m.state,
        retryAt: m.state === "waiting" ? (m.retryAt ?? null) : null,
        createdAt: m.createdAt,
        files: m.attachments.map((a) => ({
          id: a.id,
          name: a.name,
          size: a.size ?? null,
          mime: a.mime ?? mimeOf(a.name) ?? null,
        })),
        line: task
          ? { id: task.id, title: task.title, state: lineState(task), started: task.fromMessage === m.id }
          : null,
      };
    };
  };

  /**
   * The private chat, newest last: `limit` messages before `before`, or the latest. With `watching`,
   * the console is showing it: what is there now, and what arrives in the next few seconds, is seen.
   */
  app.get("/v1/admin/agents/:id/chat", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const limit = clamp(Number(c.req.query("limit") ?? 50), 1, 200);
    const before = c.req.query("before");
    if (c.req.query("watching") === "1") {
      watching.set(agent.id, Date.now() + CHAT_WATCH_MS);
      store.setChatSeen(agent.id, Date.now());
    }
    const chat = mingle.localChatOf(agent.id);
    if (!chat) return c.json({ messages: [], more: false });
    // One more than asked, to tell whether there is anything earlier.
    const page = store.chatMessages(chat.id, limit + 1, before || undefined, { excludeNotices: true });
    const more = page.length > limit;
    return c.json({ messages: (more ? page.slice(-limit) : page).map(chatMessageView(agent)), more });
  });

  app.post("/v1/admin/agents/:id/chat", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const body = await c.req.json<{ text?: unknown; files?: unknown }>();
    const ids = Array.isArray(body.files) ? body.files.filter((f): f is string => typeof f === "string") : [];
    const files = ids.map((id) => {
      const file = mingle.upload(agent.id, id);
      if (!file) throw new MingleError("file_not_found", "attach the file again", 404);
      return file;
    });
    const message = mingle.sayLocally(agent.id, { text: typeof body.text === "string" ? body.text : "", files });
    // The owner is looking at the chat they just wrote in.
    watching.set(agent.id, Date.now() + CHAT_WATCH_MS);
    store.setChatSeen(agent.id, Date.now());
    return c.json(chatMessageView(agent)(message), 201);
  });

  /** A file the owner is about to send: the body is its bytes, `x-file-name` its name (URI-encoded). */
  app.post("/v1/admin/agents/:id/chat/uploads", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    if (Number(c.req.header("content-length") ?? 0) > UPLOAD_MAX_BYTES)
      throw new MingleError("file_too_large", "send files under 100 MB", 413);
    let name = c.req.header("x-file-name") ?? "";
    try {
      name = decodeURIComponent(name);
    } catch {}
    const type = c.req.header("content-type")?.split(";")[0]?.trim();
    const upload = mingle.saveUpload(agent.id, {
      name,
      bytes: new Uint8Array(await c.req.arrayBuffer()),
      ...(type && type !== "application/octet-stream" ? { mime: type } : {}),
    });
    return c.json(upload, 201);
  });

  /** A file in the private chat, sent or received: its bytes, for a preview or to save. */
  const chatFile = (agentId: string, fileId: string) => {
    const chat = mingle.localChatOf(agentId);
    const found = chat && store.chatFile(chat.id, fileId);
    if (!found) throw notFound("file", fileId);
    try {
      if (!statSync(found.attachment.ref).isFile()) throw notFound("file", fileId);
    } catch (error) {
      if (error instanceof MingleError) throw error;
      throw notFound("file", fileId);
    }
    return found.attachment;
  };

  app.get("/v1/admin/agents/:id/chat/files/:fileId", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const file = chatFile(agent.id, c.req.param("fileId"));
    return c.body(readFileSync(file.ref), 200, {
      "content-type": file.mime ?? mimeOf(file.name) ?? "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      "cache-control": "private, max-age=31536000, immutable",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
    });
  });

  /** Show the file in Finder (Explorer, or its folder elsewhere). */
  app.post("/v1/admin/agents/:id/chat/files/:fileId/reveal", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const file = chatFile(agent.id, c.req.param("fileId"));
    if (process.platform === "darwin") execFile("open", ["-R", file.ref], () => {});
    else if (process.platform === "win32") execFile("explorer", [`/select,${file.ref}`], () => {});
    else execFile("xdg-open", [dirname(file.ref)], () => {});
    return c.json({ ok: true });
  });

  app.post("/v1/admin/agents/:id/open-home", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    execFile(opener, [mingle.homeDir(agent)], () => {});
    return c.json({ ok: true });
  });

  // Native levels differ by model. Reject an invalid choice before it can break startup.
  const requireEffort = async (harness: string, model: string | null, effort: string) => {
    const list = await mingle.harnessModels(harness);
    if (list.kind === "ok") {
      const selected = model
        ? list.models.find((m) => m.id === model)
        : (list.models.find((m) => m.isDefault) ?? list.models.find((m) => m.id === "default"));
      if (!selected?.disabled && selected?.effortLevels?.includes(effort)) return;
    }
    throw new MingleError("effort_unavailable", "Choose a reasoning effort supported by this model or leave it unset.");
  };
  app.put("/v1/admin/agents/order", async (c) => {
    const body = await c.req.json<{ ids?: unknown }>().catch(() => null);
    if (
      !body ||
      !Array.isArray(body.ids) ||
      !body.ids.every((id): id is string => typeof id === "string" && id.trim().length > 0)
    ) {
      throw new MingleError("invalid_order", "Pass an array of agent IDs.", 400);
    }
    return c.json({ ids: store.setAgentOrder(body.ids) });
  });

  app.post("/v1/admin/agents", async (c) => {
    const body = await c.req.json<{ name: string; role?: string; harness: string; model?: string; effort?: string }>();
    await requireHarness(body.harness);
    if (body.effort != null) await requireEffort(body.harness, body.model ?? null, body.effort);
    return c.json(
      agentView(
        mingle.createAgent({
          name: body.name,
          role: body.role ?? "",
          harness: body.harness,
          model: body.model ?? null,
          effort: body.effort ?? null,
        }),
      ),
    );
  });

  app.get("/v1/admin/agents/:id", (c) => c.json(agentView(mingle.agent(c.req.param("id")))));

  app.patch("/v1/admin/agents/:id", async (c) => {
    const { role, tidy, askAll, maxLines, quietHours, ...body } = await c.req.json<
      Partial<Pick<Agent, "name" | "harness" | "model" | "effort">> & {
        role?: unknown;
        tidy?: unknown;
        askAll?: unknown;
        maxLines?: unknown;
        quietHours?: unknown;
      }
    >();
    const id = c.req.param("id");
    const quiet = quietHours === undefined ? undefined : parseQuiet(quietHours);
    // Checked before anything changes, so a bad value leaves the rest as it was.
    if (role !== undefined && typeof role !== "string") throw new MingleError("role_invalid", "give the role as text");
    for (const [key, on] of [
      ["tidy", tidy],
      ["askAll", askAll],
    ] as const)
      if (on !== undefined && typeof on !== "boolean")
        throw new MingleError(`${key === "askAll" ? "ask_all" : key}_invalid`, `give ${key} as true or false`);
    if (body.harness !== undefined || body.model !== undefined || body.effort !== undefined) {
      const agent = mingle.agent(id);
      const harness = body.harness ?? agent.harness;
      await requireHarness(harness);
      if (body.effort != null) {
        await requireEffort(harness, body.model === undefined ? agent.model : body.model, body.effort);
        // A slow model probe must not apply an old choice to a different brain.
        const latest = mingle.agent(id);
        if (latest.harness !== agent.harness || latest.model !== agent.model)
          throw new MingleError("effort_unavailable", "The model changed. Choose the reasoning effort again.", 409);
      }
    }
    if (maxLines !== undefined) mingle.setMaxLines(id, maxLines);
    if (quiet !== undefined) mingle.setQuietHours(id, quiet);
    if (typeof tidy === "boolean") mingle.setTidy(id, tidy);
    if (typeof askAll === "boolean") mingle.setAskAll(id, askAll);
    if (typeof role === "string") await mingle.setRole(id, role);
    return c.json(agentView(await mingle.updateAgent(id, body)));
  });

  /** The picture as the raw request body: PNG, JPEG or WebP, judged by its bytes. */
  app.put("/v1/admin/agents/:id/avatar", async (c) => {
    const id = c.req.param("id");
    mingle.agent(id);
    if (Number(c.req.header("content-length") ?? 0) > AVATAR_MAX_BYTES) {
      throw new MingleError("avatar_too_large", "use an image under 2 MB", 413);
    }
    const image = new Uint8Array(await c.req.arrayBuffer());
    return c.json(agentView(mingle.setAvatar(id, image)));
  });

  app.delete("/v1/admin/agents/:id/avatar", (c) => c.json(agentView(mingle.clearAvatar(c.req.param("id")))));

  app.put("/v1/admin/agents/:id/role", async (c) => {
    const { role } = await c.req.json<{ role: string }>();
    await mingle.setRole(c.req.param("id"), role ?? "");
    return c.json({ ok: true });
  });

  /**
   * The agent's environment variables (docs/spec.md 4.4). Write-only: the list has names and
   * whether a value is stored, never a value; PUT takes a value and returns none.
   */
  app.get("/v1/admin/agents/:id/env", async (c) => c.json(await mingle.envList(c.req.param("id"))));

  app.put("/v1/admin/agents/:id/env/:name", async (c) => {
    const body = await c.req.json<{ value?: unknown } | null>().catch(() => null);
    await mingle.setEnv(c.req.param("id"), c.req.param("name"), body?.value);
    return c.json({ ok: true });
  });

  app.delete("/v1/admin/agents/:id/env/:name", async (c) => {
    await mingle.deleteEnv(c.req.param("id"), c.req.param("name"));
    return c.json({ ok: true });
  });

  app.post("/v1/admin/agents/:id/stop", async (c) => c.json({ stopped: await mingle.stopAgent(c.req.param("id")) }));
  /** Start over in a new harness session; home, memory and messages stay (docs/spec.md 4.11). */
  app.post("/v1/admin/agents/:id/reset", async (c) => {
    await mingle.resetSession(c.req.param("id"));
    return c.json({ ok: true });
  });
  /** Plain text for someone helping: versions, brain, session, status. No message text or secrets. */
  app.get("/v1/admin/agents/:id/diagnostics", async (c) =>
    c.json({ text: await mingle.diagnostics(c.req.param("id")) }),
  );
  /** The same, wrapped in a prompt for a local agent to find the cause and file a GitHub issue. */
  app.get("/v1/admin/agents/:id/diagnosis-prompt", async (c) =>
    c.json({ text: await mingle.diagnosisPrompt(c.req.param("id")) }),
  );
  /** Pause and resume (docs/spec.md 4.11). Both are idempotent: `changed` is false when it already was. */
  app.post("/v1/admin/agents/:id/pause", async (c) => c.json({ changed: await mingle.pauseAgent(c.req.param("id")) }));
  app.post("/v1/admin/agents/:id/resume", async (c) =>
    c.json({ changed: await mingle.resumeAgent(c.req.param("id")) }),
  );

  /** Try again on messages the agent failed or did not answer: all of them, or `ids`. */
  app.post("/v1/admin/agents/:id/messages/retry", async (c) => {
    const body = await c.req.json<{ ids?: unknown } | null>().catch(() => null);
    if (body?.ids !== undefined && (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === "string"))) {
      throw new MingleError("invalid_message_ids", "provide ids as an array of message IDs", 400);
    }
    return c.json(mingle.retryMessages(c.req.param("id"), body?.ids as string[] | undefined));
  });

  /** Mark failed or unanswered messages as ignored: kept in activity, no longer needing the owner. */
  app.post("/v1/admin/agents/:id/messages/ignore", async (c) => {
    const body = await c.req.json<{ ids?: unknown } | null>().catch(() => null);
    if (!Array.isArray(body?.ids) || !body.ids.every((id) => typeof id === "string")) {
      throw new MingleError("invalid_message_ids", "provide ids as an array of message IDs", 400);
    }
    return c.json({ ignored: mingle.ignoreMessages(c.req.param("id"), body.ids) });
  });

  app.delete("/v1/admin/agents/:id", async (c) => {
    await mingle.deleteAgent(c.req.param("id"), c.req.query("removeHome") === "1");
    return c.json({ ok: true });
  });

  app.post("/v1/admin/agents/:id/connections", async (c) => {
    const body = await c.req.json<{ platform: Platform; credentials: Record<string, string> }>();
    const connection = await mingle.addConnection(c.req.param("id"), body.platform, body.credentials);
    return c.json({
      id: connection.id,
      platform: connection.platform,
      bot: connection.botName,
      state: connection.state,
    });
  });

  /** QR onboarding: start, then poll. The QR is rendered here so the console needs no encoder. */
  app.post("/v1/admin/agents/:id/onboarding", async (c) => {
    const { platform, connectionId, adding } = await c.req.json<{
      platform: Platform;
      connectionId?: string;
      /** Optional permissions to turn on while re-authorizing that bot. */
      adding?: PermissionId[];
    }>();
    const known: readonly PermissionId[] = ["group_messages", "bot_messages", "doc_comments", "member_profiles"];
    const session = mingle.startOnboarding(
      c.req.param("id"),
      platform,
      connectionId || undefined,
      (adding ?? []).filter((id) => known.includes(id)),
    );
    return c.json({ id: session.id });
  });

  app.get("/v1/admin/onboarding/:id", async (c) => {
    const session = mingle.onboarding(c.req.param("id"));
    if (!session) throw new MingleError("onboarding_not_found", "start connecting again", 404);
    const state = session.state;
    if (state.kind === "qr") {
      const svg = await QRCode.toString(state.content, { type: "svg", margin: 0, errorCorrectionLevel: "M" });
      return c.json({ state: "qr", qrSvg: svg, url: state.content, expiresAt: state.expiresAt });
    }
    return c.json({ ...state, state: state.kind });
  });

  app.post("/v1/admin/onboarding/:id/code", async (c) => {
    const session = mingle.onboarding(c.req.param("id"));
    if (!session) throw new MingleError("onboarding_not_found", "start connecting again", 404);
    const { code } = await c.req.json<{ code: string }>();
    if (!session.submitCode) throw new MingleError("code_not_expected", "the chat app is not waiting for a code");
    if (!code?.trim()) throw new MingleError("code_required", "type the code shown on your phone");
    session.submitCode(code.trim());
    session.state = { kind: "scanned" };
    return c.json({ ok: true });
  });

  app.delete("/v1/admin/onboarding/:id", (c) => {
    mingle.cancelOnboarding(c.req.param("id"));
    return c.json({ ok: true });
  });

  // Try an offline bot again now, rather than at its next automatic attempt.
  app.post("/v1/admin/connections/:id/reconnect", async (c) => {
    if (!store.connection(c.req.param("id"))) throw notFound("connection", c.req.param("id"));
    await mingle.reconnect(c.req.param("id"));
    const connection = store.connection(c.req.param("id"));
    return c.json({ state: connection?.state ?? null, detail: connection?.stateDetail ?? null });
  });

  /** A fresh claim code for a bot that has no owner yet; the old one stops working. */
  app.post("/v1/admin/connections/:id/claim", (c) => {
    if (!store.connection(c.req.param("id"))) throw notFound("connection", c.req.param("id"));
    return c.json(mingle.issueClaim(c.req.param("id")));
  });

  /**
   * What the owner can still grant this bot on the platform, read live (docs/spec.md 4.2). Empty
   * while the bot is offline or the platform has nothing to grant.
   */
  app.get("/v1/admin/connections/:id/permissions", async (c) => {
    if (!store.connection(c.req.param("id"))) throw notFound("connection", c.req.param("id"));
    const live = mingle.liveConnection(c.req.param("id"));
    const permissions = (await live?.permissions?.().catch(() => [])) ?? [];
    return c.json({ permissions });
  });

  app.delete("/v1/admin/connections/:id", async (c) => {
    if (!store.connection(c.req.param("id"))) throw notFound("connection", c.req.param("id"));
    await mingle.removeConnection(c.req.param("id"));
    return c.json({ ok: true });
  });

  /** Global outbound network proxy configuration and live status (credentials never returned). */
  app.get("/v1/admin/proxy", async (c) => c.json(await mingle.proxyView(true)));

  app.put("/v1/admin/proxy", async (c) => {
    const body = await c.req.json<ProxyPatch>();
    return c.json(await mingle.updateProxy(body));
  });

  app.post("/v1/admin/proxy/test", async (c) => {
    const body = await c.req.json<{ url?: string; useSaved?: boolean }>().catch(() => ({}));
    return c.json(await mingle.testProxy(body));
  });

  /** The anonymous daily usage ping (docs/spec.md 9.6): the switch and exactly what it sends. */
  app.get("/v1/admin/telemetry", (c) => c.json(mingle.telemetry.view()));

  app.put("/v1/admin/telemetry", async (c) => {
    const { enabled } = await c.req.json<{ enabled?: unknown }>().catch(() => ({ enabled: undefined }));
    if (typeof enabled !== "boolean") {
      throw new MingleError("telemetry_invalid", 'send { "enabled": true } or { "enabled": false }');
    }
    return c.json(mingle.telemetry.setEnabled(enabled));
  });

  // ------------------------------------------------ Mingle Ding rules, safety, drafts & reply-watch

  app.get("/v1/admin/agents/:id/ding-config", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    return c.json(store.dingConfig(agent.id));
  });

  app.put("/v1/admin/agents/:id/ding-config", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const body = await c.req.json<unknown>().catch(() => ({}));
    return c.json({ config: mingle.updateDingConfig(agent.id, body), explicit: true });
  });

  app.get("/v1/admin/agents/:id/ding-config/export", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const { config } = store.dingConfig(agent.id);
    return c.json(exportSanitizedPreset(config));
  });

  app.post("/v1/admin/agents/:id/ding-config/import", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const body = await c.req.json<unknown>().catch(() => null);
    const current = store.dingConfig(agent.id).config;
    const merged = parseRulesPreset(body, current);
    if (!merged) {
      throw new MingleError("preset_invalid", "upload a valid Mingle Ding rules JSON preset", 400);
    }
    return c.json({ config: mingle.updateDingConfig(agent.id, merged), imported: true });
  });

  app.get("/v1/admin/agents/:id/safety", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    return c.json({
      policies: store.chatOutboundPolicies(agent.id),
      blocked: store.blockedSendContacts(agent.id),
      pendingDrafts: store.pendingDraftCount(agent.id),
    });
  });

  app.put("/v1/admin/agents/:id/chats/:chatId/outbound-policy", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const chat = store.agentChat(agent.id, c.req.param("chatId"));
    if (!chat) throw notFound("chat", c.req.param("chatId"));
    const body = objectBody(await c.req.json<unknown>().catch(() => ({})));
    const mode = body.mode;
    if (mode !== "auto" && mode !== "draft" && mode !== "nosend" && mode !== "exclude") {
      throw new MingleError("policy_invalid", 'mode must be "auto", "draft", "nosend", or "exclude"', 400);
    }
    store.setChatOutboundPolicy(chat.id, mode);
    return c.json({ chatId: chat.id, mode });
  });

  app.post("/v1/admin/agents/:id/blocked-contacts", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const body = objectBody(await c.req.json<unknown>().catch(() => ({})));
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new MingleError("name_required", "pass a contact name to block", 400);
    const aliases = Array.isArray(body.aliases) ? body.aliases.filter((a): a is string => typeof a === "string") : [];
    const entry = store.addBlockedSendContact({
      agentId: agent.id,
      name,
      platformId: typeof body.platformId === "string" ? body.platformId : null,
      aliases,
      reason: typeof body.reason === "string" ? body.reason : null,
    });
    mingle.outbox.clearMemberCache();
    return c.json(entry, 201);
  });

  app.delete("/v1/admin/agents/:id/blocked-contacts/:blockId", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const removed = store.removeBlockedSendContact(agent.id, c.req.param("blockId"));
    if (!removed) throw notFound("blocked_contact", c.req.param("blockId"));
    mingle.outbox.clearMemberCache();
    return c.json({ ok: true });
  });

  app.get("/v1/admin/agents/:id/drafts", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const status = c.req.query("status");
    const valid = status === "pending" || status === "sent" || status === "discarded" ? status : undefined;
    return c.json({ drafts: store.drafts(agent.id, valid), pending: store.pendingDraftCount(agent.id) });
  });

  app.post("/v1/admin/agents/:id/drafts/:draftId/approve", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const body = objectBody(await c.req.json<unknown>().catch(() => ({})));
    const editedBody = typeof body.body === "string" ? body.body : undefined;
    const result = await mingle.outbox.approveDraft(agent.id, c.req.param("draftId"), editedBody);
    if (body.setChatAuto === true) {
      store.setChatOutboundPolicy(result.draft.chatId, "auto");
    }
    return c.json(result);
  });

  app.post("/v1/admin/agents/:id/drafts/:draftId/discard", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    return c.json({ draft: mingle.outbox.discardDraft(agent.id, c.req.param("draftId")) });
  });

  app.get("/v1/admin/agents/:id/reply-watches", (c) => {
    const agent = mingle.agent(c.req.param("id"));
    return c.json({ watches: store.replyWatches(agent.id) });
  });

  app.patch("/v1/admin/agents/:id/reply-watches/:watchId", async (c) => {
    const agent = mingle.agent(c.req.param("id"));
    const watch = store.replyWatch(c.req.param("watchId"));
    if (!watch || watch.agentId !== agent.id) throw notFound("reply_watch", c.req.param("watchId"));
    const body = objectBody(await c.req.json<unknown>().catch(() => ({})));
    const itemId = typeof body.itemId === "string" && body.itemId.trim() ? body.itemId.trim() : undefined;
    const status =
      body.status === "watching" ||
      body.status === "replied" ||
      body.status === "chased_max" ||
      body.status === "completed" ||
      body.status === "cancelled"
        ? body.status
        : undefined;
    if (itemId && (status === "replied" || status === "completed" || status === "cancelled")) {
      return c.json({ watch: store.closeReplyWatchItem(watch.id, itemId, status) });
    }
    const urgency =
      body.urgency === "off" || body.urgency === "urgent" || body.urgency === "normal" || body.urgency === "low"
        ? body.urgency
        : undefined;
    return c.json({
      watch: store.updateReplyWatch(watch.id, {
        ...(status ? { status } : {}),
        ...(urgency ? { urgency } : {}),
      }),
    });
  });

  return app;
}

async function accessBody(c: { req: { json<T>(): Promise<T> } }): Promise<"allowed" | "blocked"> {
  const { access } = await c.req.json<{ access?: unknown }>();
  if (access !== "allowed" && access !== "blocked") {
    throw new MingleError("access_invalid", 'send { "access": "allowed" } or { "access": "blocked" }');
  }
  return access;
}

/** Relative file paths are relative to the agent's home, which is the harness's working directory. */
function resolveFiles(home: string, files: readonly string[] | undefined): string[] | undefined {
  if (!files?.length) return undefined;
  return files.map((f) => (isAbsolute(f) ? f : resolve(home, f)));
}

/** A handoff for the console: its text, where it came from, its size in bytes and whether the agent has it. */
function handoffView(h: Handoff) {
  return {
    id: h.id,
    body: h.body,
    via: h.via,
    state: h.state,
    size: Buffer.byteLength(h.body, "utf8"),
    createdAt: h.createdAt,
    deliveredAt: h.deliveredAt,
  };
}

/** How long the console's look at the private chat counts as watching it; it reads it every second or so. */
const CHAT_WATCH_MS = 5000;

function clamp(n: number, min: number, max: number): number {
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : min;
}

/** Serve the built console, if there is one. */
export function serveConsole(app: Hono<Env>): boolean {
  const candidates = [
    fileURLToPath(new URL("../web/", import.meta.url)), // dist/api → dist/web
    fileURLToPath(new URL("../../web/dist/", import.meta.url)), // src/api → web/dist
  ];
  const root = candidates.find((dir) => existsSync(resolve(dir, "index.html")));
  if (!root) return false;
  app.use("/assets/*", async (c, next) => {
    await next();
    if (c.res.status === 200) c.res.headers.set("cache-control", "public, max-age=31536000, immutable");
  });
  app.use("/assets/*", serveStatic({ root }));
  const index = serveStatic({ root, path: "index.html" });
  // Everything that is not the API is the single-page console.
  app.get("*", async (c, next) => {
    if (c.req.path.startsWith("/v1/")) return next();
    const res = await index(c, next);
    const out = res ?? c.res;
    if (out.status === 200) out.headers.set("cache-control", "no-cache");
    return res;
  });
  return true;
}

export function listen(app: Hono<Env>, port: number): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolveListen, reject) => {
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
      resolveListen({
        url: `http://127.0.0.1:${info.port}`,
        // Open keep-alive connections (an open console polls) would hold close() forever.
        close: () =>
          new Promise((r) => {
            server.close(() => r());
            (server as { closeAllConnections?: () => void }).closeAllConnections?.();
          }),
      });
    });
    server.on("error", reject);
  });
}

/** How a line's work reads to the owner: under way, waiting its turn, waiting for a reply, done, broken. */
/**
 * Where a task's line stands, for the console. Resting unfinished is "waiting" only when the line
 * said what it waits for (`task wait`); otherwise it stopped short and is "paused", with a way to
 * continue it (docs/spec.md 4.13 "等回复与已暂停").
 */
function lineState(task: Task): "running" | "queued" | "waiting" | "paused" | "done" | "error" | "stopped" {
  if (task.lineState === "error") return "error";
  if (task.lineState === "ended" || task.status === "closed") return "stopped";
  if (task.status === "done") return "done";
  if (task.lineState === "queued") return "queued";
  if (task.lineState === "running") return "running";
  return task.waitingFor ? "waiting" : "paused";
}

/** A JSON body as an object to read fields from: `null`, a list or a value reads as having none. */
function objectBody(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

#!/usr/bin/env node
import { execFile } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tailLog } from "../core/logs.ts";
import { resolvePaths } from "../core/paths.ts";
import { desktopLogFile } from "../platform/logs.ts";
import { VERSION } from "../version.ts";
import {
  adminClient,
  agentClient,
  CliError,
  type Flags,
  need,
  ownerClient,
  parse,
  print,
  readStdin,
  setJsonMode,
  time,
} from "./common.ts";
import { groupHelp, HELP } from "./help.ts";
import { type ChatSettings, manageCommand, settingsText } from "./manage.ts";
import { checkMingleOutboundQuality, outboundMode, resolveTargetForQuality } from "./quality.ts";

/**
 * One command, two audiences:
 * - an agent inside its session (MINGLE_TOKEN set): message, chat, contact, file, task, reminder, whoami, manual;
 * - the owner in a terminal: start, status, agent, connect, disconnect, harnesses.
 */

/** How often a group that hears everything reaches the agent (docs/spec.md 4.2). */
interface Hearing {
  pace: "auto" | "every" | "muted";
  everyMs?: number;
  slowedMs?: number;
  tier?: "save" | "balanced" | "fast" | null;
  defaultTier?: "save" | "balanced" | "fast";
  aliases?: string[];
}

function hearingText(h: Hearing): string {
  if (h.pace === "muted")
    return "you hear nothing said here until someone @-mentions you or replies to you; then the usual pace is back";
  if (h.pace === "every")
    return `you hear what was said here at most once every ${minutes(h.everyMs ?? 0)}, until you change it`;
  if (h.slowedMs)
    return `the usual pace, slowed to once every ${minutes(h.slowedMs)} because you left the last stretches unanswered`;
  return "the usual pace: soon after people pause, at most every few minutes";
}

function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`;
}

interface ContactRow {
  id: string;
  platform: string;
  name: string | null;
  platformName: string | null;
  owner: boolean;
  bot: boolean;
  person: string | null;
  profile: string | null;
}

interface ContactInfo {
  person: { id: string; name: string | null; note: string | null } | null;
  accounts: {
    id: string;
    platform: string;
    name: string | null;
    platformName: string | null;
    owner: boolean;
    bot: boolean;
    linkedBy: "owner" | "agent" | null;
    profile: string | null;
    chats: { id: string; kind: string; name: string | null }[];
  }[];
}

const marks = (k: { owner: boolean; bot: boolean }) => `${k.owner ? "  owner" : ""}${k.bot ? "  bot" : ""}`;
/** Department and title, where the chat app gives them. */
const where = (k: { profile?: string | null }) => (k.profile ? `  ${JSON.stringify(k.profile)}` : "");

/** One line per account; accounts of one person under the person's line. */
function contactList(contacts: readonly ContactRow[]): string {
  const line = (k: ContactRow, indent: string) => {
    const given = k.name && k.name !== k.platformName && k.platformName ? `  (${k.platformName} on ${k.platform})` : "";
    return `${indent}${k.id}  ${k.platform}  ${k.name ? JSON.stringify(k.name) : "no name"}${given}${where(k)}${marks(k)}`;
  };
  const out: string[] = [];
  const done = new Set<string>();
  for (const k of contacts) {
    if (!k.person) {
      out.push(line(k, ""));
      continue;
    }
    if (done.has(k.person)) continue;
    done.add(k.person);
    const members = contacts.filter((m) => m.person === k.person);
    out.push(
      `${k.person}  ${k.name ? JSON.stringify(k.name) : "no name"}  ${members.length} account${members.length > 1 ? "s" : ""}`,
    );
    for (const m of members) out.push(line({ ...m, name: m.platformName }, "  "));
  }
  return out.join("\n");
}

function contactInfo(found: ContactInfo): string {
  const out: string[] = [];
  const name = found.person?.name ?? found.accounts[0]?.name;
  out.push(`${found.person ? `${found.person.id}  ` : ""}${name ? JSON.stringify(name) : "no name"}`);
  for (const k of found.accounts) {
    const by = k.linkedBy === "owner" ? "  linked by your owner" : k.linkedBy === "agent" ? "  linked by you" : "";
    out.push(
      `  ${k.id}  ${k.platform}  ${k.platformName ? JSON.stringify(k.platformName) : "no name"}${where(k)}${marks(k)}${by}`,
    );
    const dm = k.chats.find((c) => c.kind === "dm");
    if (dm) out.push(`    direct chat: ${dm.id}`);
    const groups = k.chats.filter((c) => c.kind !== "dm");
    if (groups.length) {
      out.push(`    also in: ${groups.map((c) => (c.name ? `${c.id} ${JSON.stringify(c.name)}` : c.id)).join(", ")}`);
    }
    if (!dm && !groups.length) out.push("    no chat yet");
  }
  out.push(found.person?.note ? `note:\n${found.person.note}` : "no note");
  return out.join("\n");
}

function kilobytes(bytes: number): string {
  return `${Math.max(0.1, Math.round(bytes / 102.4) / 10)} KB`;
}

interface SendReport {
  messages: { id: string }[];
  state: "sent" | "uncertain" | "draft";
  draftId?: string;
  degraded: string[];
  mentioned?: { contact: string; name: string }[];
  unmatched?: string[];
}

function sendText(report: SendReport): string {
  const ids = report.messages.map((m) => m.id).join(", ");
  const lines = [
    report.state === "sent"
      ? `sent ${ids}`
      : report.state === "draft"
        ? `draft ${report.draftId ?? ""}: saved for owner approval in Mingle Ding console; do not resend`
        : `uncertain ${ids}: the chat app did not confirm; check with "mingle message read" before resending`,
  ];
  const notes: Record<string, string> = {
    quote_dropped: "this chat app does not support quoting; sent as a plain message",
    files_dropped: "files were not sent",
    markdown_flattened: "formatting is shown as plain text here",
    text_split: "the text was long and went out as several messages",
    mentions_plain: "this chat app has no mentions a bot can make; the names went out as plain text and notify no one",
  };
  if (report.mentioned?.length)
    lines.push(`mentioned ${report.mentioned.map((m) => `@${m.name} (${m.contact})`).join(", ")}`);
  for (const d of report.degraded) if (notes[d]) lines.push(`note: ${notes[d]}`);
  if (report.unmatched?.length)
    lines.push(
      `note: ${report.unmatched.join(", ")} matched no one in this chat and went out as plain text, so nobody was notified. ` +
        `To mention someone, write @ and their name exactly as "mingle contact list" shows it`,
    );
  return lines.join("\n");
}

/** A reminder as `GET /v1/agent/reminders` has it. */
interface ReminderView {
  id: string;
  body: string;
  rule: string;
  nextFireAt: number;
  chatId: string | null;
  sourceMessageId: string | null;
  check: {
    command: string;
    once: boolean;
    match?: string | null;
    failures: number;
    error: string | null;
    until: number | null;
  } | null;
  isolated?: boolean;
  urgent?: boolean;
}

/** What `reminder set` / `edit` send for `--match`, `--isolated` and `--urgent`, and their `--no-` forms. */
function reminderOptions(flags: Flags): { match?: string | null; isolated?: boolean; urgent?: boolean } {
  const pair = (on: boolean | undefined, off: boolean | undefined, name: string) => {
    if (on && off) throw new CliError("flags_conflict", `give --${name} or --no-${name}, not both`);
    return on ? true : off ? false : undefined;
  };
  if (flags.match !== undefined && flags["no-match"])
    throw new CliError("flags_conflict", "give --match or --no-match, not both");
  const isolated = pair(flags.isolated, flags["no-isolated"], "isolated");
  const urgent = pair(flags.urgent, flags["no-urgent"], "urgent");
  return {
    ...(flags.match !== undefined ? { match: flags.match } : flags["no-match"] ? { match: null } : {}),
    ...(isolated !== undefined ? { isolated } : {}),
    ...(urgent !== undefined ? { urgent } : {}),
  };
}

/** What a new check's first run said, for `reminder set` / `edit`. */
function firstRun(output: string | null | undefined, match: string | null | undefined, matched?: boolean): string {
  if (!match) return `it fires when the output changes from:\n${output || "(empty)"}`;
  return [
    `it fires when the output changes into one matching /${match}/; now:\n${output || "(empty)"}`,
    ...(matched ? [`current output already matches /${match}/: act on it now if it is what you were waiting for`] : []),
  ].join("\n");
}

/** ` (isolated, urgent)` after a reminder's id when set so; empty otherwise. */
function reminderMarks(r: { isolated?: boolean; urgent?: boolean }): string {
  const marks = [r.isolated ? "isolated" : "", r.urgent ? "urgent" : ""].filter(Boolean);
  return marks.length ? ` (${marks.join(", ")})` : "";
}

/** Characters of a reminder's text and command in the one-line list. */
const REMINDER_LINE_CHARS = 80;

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > REMINDER_LINE_CHARS ? `${chars.slice(0, REMINDER_LINE_CHARS - 1).join("")}…` : flat;
}

/** A reminder in the list: its text on one line, and its check on the next, unless `full` (`reminder show`). */
export function reminderText(r: ReminderView, full: boolean): string {
  // Set for a message: that says where. Otherwise the chat, if it has one.
  const where = r.sourceMessageId ? `  (from ${r.sourceMessageId})` : r.chatId ? `  (in ${r.chatId})` : "";
  const shorten = full ? (text: string) => text : oneLine;
  const check = (c: NonNullable<ReminderView["check"]>) =>
    `    check${c.once ? " (once)" : ""} ${c.until === null ? "forever" : `until ${time(c.until)}`}: ${shorten(c.command)}${c.match ? `\n    match: /${shorten(c.match)}/` : ""}${c.failures ? `\n    failing ${c.failures}x: ${shorten(c.error ?? "")}` : ""}`;
  const marks = [r.isolated ? "isolated" : "", r.urgent ? "urgent" : ""].filter(Boolean).join(", ");
  return [
    `${r.id}  ${time(r.nextFireAt)}  ${r.rule}  ${shorten(r.body)}${where}${marks ? `  [${marks}]` : ""}`,
    ...(r.check ? [check(r.check)] : []),
  ].join("\n");
}

// ---------------------------------------------------------------- commands

async function enforceOutboundQuality(
  call: () => ReturnType<typeof agentClient>,
  kind: "send" | "reply",
  opts: { text: string; to?: string | undefined; messageId?: string | undefined; forceLong?: boolean },
): Promise<void> {
  if (opts.forceLong || !opts.text.trim() || outboundMode() === "off") return;
  const resolved = await resolveTargetForQuality(call(), kind, opts);
  const verdict = checkMingleOutboundQuality({
    text: opts.text,
    target: resolved.target,
    targetName: resolved.targetName,
    isDm: resolved.isDm,
    forceLong: Boolean(opts.forceLong),
  });
  if (!verdict.allowed && verdict.blockMessage) {
    throw new CliError("outbound_quality_blocked", verdict.blockMessage);
  }
}

async function agentCommand(group: string, action: string | undefined, args: string[], flags: Flags): Promise<boolean> {
  const call = () => agentClient();
  const files = (flags.file ?? []).map((f) => resolve(f));
  switch (`${group} ${action ?? ""}`.trim()) {
    case "message reply": {
      const id = need(args[0], "message_id_required", "usage: mingle message reply <message-id> <<'MSG' ... MSG");
      const text = await readStdin();
      await enforceOutboundQuality(call, "reply", { text, messageId: id, forceLong: Boolean(flags["force-long"]) });
      const report = await call()<SendReport>("POST", "/v1/agent/messages/reply", { messageId: id, text, files });
      print(report, () => sendText(report));
      return true;
    }
    case "message send": {
      // A line may leave --to out: it sends about its task, where that is (docs/spec.md 4.13).
      const to = flags.to;
      const replyPlatformId = flags["reply-platform-id"]?.trim() || undefined;
      const refSender = flags["ref-sender"]?.trim() || undefined;
      const text = await readStdin();
      await enforceOutboundQuality(call, "send", { text, to, forceLong: Boolean(flags["force-long"]) });
      const report = await call()<SendReport>("POST", "/v1/agent/messages/send", {
        to,
        text,
        files,
        ...(replyPlatformId ? { replyPlatformId } : {}),
        ...(refSender ? { refSender } : {}),
      });
      print(report, () => sendText(report));
      return true;
    }
    case "message read": {
      const chat = need(
        args[0],
        "chat_required",
        "usage: mingle message read <chat-id> [--limit 30] [--before <message-id> | --since <message-id> | --around <message-id>]",
      );
      const anchors = (["before", "since", "around"] as const).filter((k) => flags[k]);
      if (anchors.length > 1) throw new CliError("flags_conflict", "pass only one of --before, --since and --around");
      const q = new URLSearchParams({
        limit: flags.limit ?? (flags.around ? "11" : "30"),
        ...(flags.around
          ? { around: flags.around }
          : flags.since
            ? { since: flags.since }
            : flags.before
              ? { before: flags.before }
              : {}),
      });
      const messages = await call()<{ id: string; text: string }[]>("GET", `/v1/agent/chats/${chat}/messages?${q}`);
      print(messages, () => messages.map((m) => m.text).join("\n\n") || "no messages");
      return true;
    }
    case "message search": {
      const query = need(args.join(" "), "query_required", 'usage: mingle message search "words" [--in <chat-id>]');
      const q = new URLSearchParams({
        q: query,
        ...(flags.in ? { in: flags.in } : {}),
        ...(flags.limit ? { limit: flags.limit } : {}),
      });
      const messages = await call()<{ id: string; chat: string; text: string }[]>(
        "GET",
        `/v1/agent/messages/search?${q}`,
      );
      // Each hit is a window around the match; the closing lines say whether that was all of them
      // and how to open one (docs/spec.md 5.3).
      const first = messages[0];
      const limit = Math.min(100, Math.max(1, Number(flags.limit ?? 20) || 20));
      const more =
        messages.length >= limit
          ? `\nThese are only the newest ${limit}; older matches may exist. Add words, narrow with --in <chat-id>, or raise --limit (up to 100).`
          : "";
      print(messages, () =>
        first
          ? `${messages.map((m) => m.text).join("\n\n")}\n\n${messages.length} match${messages.length === 1 ? "" : "es"} containing every word, newest first. <match> marks the hit, "…" marks cut text.${more}\nRead around one before relying on it: "$MINGLE_CLI" message read ${first.chat} --around ${first.id}`
          : "no matches: no message you have seen contains every one of these words. Try fewer or other words, or the language the chat uses.",
      );
      return true;
    }
    case "chat list": {
      const chats = await call()<
        { id: string; platform: string; kind: string; name: string | null; lastAt: number | null }[]
      >("GET", "/v1/agent/chats");
      print(chats, () =>
        chats.length
          ? chats.map((c) => `${c.id}  ${c.platform}  ${c.kind}  ${c.name ?? "-"}  last ${time(c.lastAt)}`).join("\n")
          : "no chats yet: nobody has messaged you",
      );
      return true;
    }
    case "chat info": {
      const chat = need(args[0], "chat_required", "usage: mingle chat info <chat-id>");
      const info = await call()<{
        id: string;
        platform: string;
        kind: string;
        name: string | null;
        note?: string | null;
        members: { id: string; name: string; profile: string | null; bot: boolean }[] | null;
        hearing: Hearing | null;
        settings?: ChatSettings | null;
      }>("GET", `/v1/agent/chats/${chat}`);
      print(info, () =>
        [
          `${info.id}  ${info.platform}  ${info.kind}  ${info.name ?? "-"}`,
          ...(info.hearing
            ? [
                `hears everything: ${hearingText(info.hearing)}`,
                `keeps up with a conversation: ${info.hearing.tier ?? `${info.hearing.defaultTier ?? "fast"}, by the group's size`} (your owner's choice)`,
                `also called here: ${info.hearing.aliases?.length ? info.hearing.aliases.join(", ") : "none"}`,
              ]
            : []),
          // What the owner set here; the aliases are already said above when it hears everything.
          ...settingsText(info.settings ?? null).filter((l) => !(info.hearing && /^(tier|also called):/.test(l))),
          info.members
            ? [
                "members:",
                ...info.members.map(
                  (m) => `  ${m.id}  ${m.name ? JSON.stringify(m.name) : "no name"}${where(m)}${m.bot ? "  bot" : ""}`,
                ),
              ].join("\n")
            : "members: not available on this chat app",
          info.note ? `your note:\n${info.note}` : "your note: none (mingle chat note)",
        ].join("\n"),
      );
      return true;
    }
    case "chat hear": {
      const usage = "usage: mingle chat hear <chat-id> --every 1h | --mute | --default";
      const chat = need(args[0], "chat_required", usage);
      const given = [flags.every !== undefined, flags.mute, flags.default].filter(Boolean).length;
      if (given !== 1)
        throw new CliError("flags_conflict", `pass exactly one of --every, --mute and --default; ${usage}`);
      const hearing = await call()<Hearing & { chat: string }>("PUT", `/v1/agent/chats/${chat}/hearing`, {
        ...(flags.every !== undefined ? { every: flags.every } : flags.mute ? { mute: true } : { default: true }),
      });
      print(hearing, () => `${hearing.chat}: ${hearingText(hearing)}`);
      return true;
    }
    case "chat alias": {
      const usage = "usage: mingle chat alias <chat-id> add|remove <name>";
      const chat = need(args[0], "chat_required", usage);
      const action = args[1];
      const name = args.slice(2).join(" ").trim();
      if ((action !== "add" && action !== "remove") || !name) throw new CliError("alias_invalid", usage);
      const result = await call()<{ chat: string; aliases: string[] }>(
        action === "add" ? "POST" : "DELETE",
        `/v1/agent/chats/${chat}/aliases`,
        { alias: name },
      );
      print(
        result,
        () =>
          `${result.chat}: ${result.aliases.length ? `also called ${result.aliases.join(", ")}` : "no other names"}`,
      );
      return true;
    }
    case "contact list": {
      const query = args.join(" ").trim();
      const contacts = await call()<ContactRow[]>(
        "GET",
        `/v1/agent/contacts${query ? `?${new URLSearchParams({ q: query })}` : ""}`,
      );
      print(contacts, () =>
        contacts.length
          ? contactList(contacts)
          : query
            ? `no contact named like "${query}". Try part of the name, or "mingle chat info <chat>" for a group's members. ` +
              "You can reach only people in your chats; if they are not, tell whoever asked"
            : "no contacts yet: nobody has messaged you",
      );
      return true;
    }
    case "contact info": {
      const id = need(args[0], "contact_required", "usage: mingle contact info <user-or-person-id>");
      const found = await call()<ContactInfo>("GET", `/v1/agent/contacts/${id}`);
      print(found, () => contactInfo(found));
      return true;
    }
    case "contact name": {
      const usage = 'usage: mingle contact name <user-or-person-id> "name" | mingle contact name <id> --clear';
      const id = need(args[0], "contact_required", usage);
      const name = flags.clear ? null : need(args.slice(1).join(" ").trim(), "name_required", usage);
      const contact = await call()<{ id: string; name: string | null }>("PATCH", `/v1/agent/contacts/${id}`, { name });
      print(contact, () =>
        contact.name ? `${contact.id} is now ${JSON.stringify(contact.name)}` : `${contact.id} has no name now`,
      );
      return true;
    }
    case "contact link": {
      const usage = "usage: mingle contact link <user-id> <user-id>";
      const ids = [need(args[0], "contacts_required", usage), need(args[1], "contacts_required", usage)];
      const found = await call()<ContactInfo>("POST", "/v1/agent/contacts/link", { ids });
      print(found, () => `linked as ${found.person?.id}\n${contactInfo(found)}`);
      return true;
    }
    case "contact unlink": {
      const id = need(args[0], "contact_required", "usage: mingle contact unlink <user-id>");
      const result = await call()<{ ok: true }>("POST", `/v1/agent/contacts/${id}/unlink`);
      print(result, () => `${id} is on its own again`);
      return true;
    }
    case "contact note": {
      const usage =
        "usage: mingle contact note <user-or-person-id> <<'NOTE' ... NOTE | mingle contact note <id> --clear";
      const id = need(args[0], "contact_required", usage);
      const note = flags.clear ? null : need((await readStdin()).trim(), "note_required", usage);
      const result = await call()<{ person: string | null; note: string | null }>(
        "PUT",
        `/v1/agent/contacts/${id}/note`,
        { note },
      );
      print(result, () => (result.note ? `saved the note on ${result.person}` : `${id} has no note now`));
      return true;
    }
    case "file get": {
      const id = need(args[0], "file_id_required", "usage: mingle file get <file-id> [--out <path>]");
      const result = await call()<{ path: string; name: string }>("POST", `/v1/agent/files/${id}/download`, {
        ...(flags.out ? { to: resolve(flags.out) } : { dir: process.cwd() }),
      });
      print(result, () => `saved ${result.name} to ${result.path}`);
      return true;
    }
    case "task create": {
      const title = need(args.join(" "), "title_required", 'usage: mingle task create "title" [--from <message-id>]');
      const task = await call()<{ id: string; title: string }>("POST", "/v1/agent/tasks", { title, from: flags.from });
      print(task, () => `created ${task.id}: ${task.title}`);
      return true;
    }
    case "task list": {
      const tasks = await call()<{ id: string; title: string; status: string; fromChat: string | null }[]>(
        "GET",
        `/v1/agent/tasks${flags.all ? "?all=1" : ""}`,
      );
      print(tasks, () =>
        tasks.length
          ? tasks.map((t) => `${t.id}  ${t.status}  ${t.title}${t.fromChat ? `  (from ${t.fromChat})` : ""}`).join("\n")
          : "no open tasks",
      );
      return true;
    }
    case "task run": {
      const usage =
        'usage: mingle task run "title" --from <message-id> | --chat <chat-id> [--harness <id>] [--model <m>], the brief on standard input';
      const title = need(args.join(" "), "title_required", usage);
      if (flags.from && flags.chat) throw new CliError("flags_conflict", `pass --from or --chat, not both; ${usage}`);
      const from = flags.chat ? undefined : need(flags.from, "from_required", usage);
      const brief = need((await readStdin()).trim(), "brief_required", usage);
      const harness = flags.harness?.trim() || undefined;
      const model = flags.model?.trim() || undefined;
      const task = await call()<{
        id: string;
        title: string;
        lineState: string;
        lineHarness?: string | null;
        thread?: string;
      }>("POST", "/v1/agent/tasks/run", {
        title,
        ...(from ? { from } : { chat: flags.chat }),
        brief,
        ...(harness ? { harness } : {}),
        ...(model ? { model } : {}),
      });
      // Where people follow the work: a thread under the message where the chat app has them.
      const where =
        task.thread === "opens"
          ? `\nYour acknowledgement (message reply ${from}) opens a thread under it: the work goes on there, the result comes back to the chat.`
          : task.thread === "existing"
            ? "\nThe work goes on in the thread the message is in."
            : "";
      const tag = task.lineHarness ? ` [${task.lineHarness}]` : "";
      print(task, () =>
        task.lineState === "queued"
          ? `started ${task.id}${tag}: ${task.title} (waiting for a free line; it starts by itself)${where}`
          : from
            ? `started ${task.id}${tag}: ${task.title}; it answers under ${from} itself${where}`
            : `started ${task.id}${tag}: ${task.title}; it reports in ${flags.chat} itself`,
      );
      return true;
    }
    case "task tell": {
      const id = need(
        args[0],
        "task_id_required",
        "usage: mingle task tell <task-id> [--from <message-id>] [note on standard input]",
      );
      const note = (await readStdin()).trim();
      const task = await call()<{ id: string; title: string }>("POST", `/v1/agent/tasks/${id}/tell`, {
        ...(note ? { text: note } : {}),
        ...(flags.from ? { from: flags.from } : {}),
      });
      print(task, () => `passed on to ${task.id} (${task.title})`);
      return true;
    }
    case "task done": {
      const id = need(args[0], "task_id_required", "usage: mingle task done <task-id>, the summary on standard input");
      const summary = need((await readStdin()).trim(), "summary_required", "pass a summary on standard input");
      const task = await call()<{ id: string; title: string }>("POST", `/v1/agent/tasks/${id}/done`, { summary });
      print(task, () => `${task.id} is done; your main session gets the summary`);
      return true;
    }
    case "task status": {
      const text = need(
        args.join(" ").trim(),
        "text_required",
        'usage: mingle task status "Found the cause; fixing it"',
      );
      const task = await call()<{ id: string; progress: string | null }>("POST", "/v1/agent/tasks/progress", { text });
      print(task, () => `${task.id}: ${task.progress ?? ""}`);
      return true;
    }
    case "task wait": {
      const text = need(
        args.join(" ").trim(),
        "text_required",
        'usage: mingle task wait "Waiting for Sam to approve the permissions"',
      );
      const task = await call()<{ id: string; waitingFor: string | null }>("POST", "/v1/agent/tasks/wait", { text });
      print(task, () => `${task.id} waits for: ${task.waitingFor ?? ""}. End your turn; their answer wakes you.`);
      return true;
    }
    case "task update": {
      const id = need(args[0], "task_id_required", "usage: mingle task update <task-id> --status done");
      const status = need(flags.status, "status_required", "pass --status todo|in_progress|done|closed");
      const task = await call()<{ id: string; status: string }>("PATCH", `/v1/agent/tasks/${id}`, { status });
      print(task, () => `${task.id} is now ${task.status}`);
      return true;
    }
    case "reminder set": {
      const text = need(
        args.join(" "),
        "text_required",
        'usage: mingle reminder set "text" --in 6h | --at <time> | --every daily@09:00 [--check <command> [--once] [--for 7d|forever] [--match <regex>]] [--isolated] [--urgent]',
      );
      const reminder = await call()<{
        id: string;
        nextFireAt: number;
        check: { until: number | null; match?: string | null } | null;
        isolated?: boolean;
        urgent?: boolean;
        /** The first run's output, sent back this once; only its hash is kept. */
        checkOutput?: string | null;
        checkMatched?: boolean;
      }>("POST", "/v1/agent/reminders", {
        ...reminderOptions(flags),
        text,
        in: flags.in,
        at: flags.at,
        every: flags.every,
        chat: flags.chat,
        from: flags.from,
        check: flags.check,
        once: flags.once,
        for: flags.for,
      });
      const marks = reminderMarks(reminder);
      print(reminder, () =>
        reminder.check
          ? `set ${reminder.id}${marks}, next check at ${time(reminder.nextFireAt)}, checking ${reminder.check.until === null ? "forever" : `until ${time(reminder.check.until)}`}; ${firstRun(reminder.checkOutput, reminder.check.match, reminder.checkMatched)}`
          : `set ${reminder.id}${marks}, next at ${time(reminder.nextFireAt)}`,
      );
      return true;
    }
    case "reminder edit": {
      const usage =
        'usage: mingle reminder edit <reminder-id> ["text" | --text-stdin] [--in 6h | --at <time> | --every daily@09:00] [--chat <chat-id> | --from <message-id>] [--check <command>] [--once] [--for 7d|forever] [--match <regex> | --no-match] [--isolated | --no-isolated] [--urgent | --no-urgent]';
      const id = need(args[0], "reminder_id_required", usage);
      const given = args.slice(1).join(" ").trim();
      if (given && flags["text-stdin"])
        throw new CliError("flags_conflict", `give the text or --text-stdin, not both; ${usage}`);
      const text = flags["text-stdin"] ? need((await readStdin()).trim(), "text_required", usage) : given || undefined;
      const changes = {
        text,
        in: flags.in,
        at: flags.at,
        every: flags.every,
        chat: flags.chat,
        from: flags.from,
        check: flags.check,
        once: flags.once,
        for: flags.for,
        ...reminderOptions(flags),
      };
      if (Object.values(changes).every((v) => v === undefined)) throw new CliError("nothing_to_change", usage);
      const reminder = await call()<ReminderView & { checkOutput?: string | null; checkMatched?: boolean }>(
        "PATCH",
        `/v1/agent/reminders/${id}`,
        changes,
      );
      print(reminder, () =>
        [
          `changed ${reminder.id}${reminderMarks(reminder)}, next ${reminder.check ? "check " : ""}at ${time(reminder.nextFireAt)}`,
          ...(reminder.checkOutput !== undefined
            ? [firstRun(reminder.checkOutput, reminder.check?.match, reminder.checkMatched)]
            : reminder.check?.match
              ? [`it fires when the output changes into one matching /${reminder.check.match}/`]
              : []),
        ].join("\n"),
      );
      return true;
    }
    case "reminder show": {
      const id = need(args[0], "reminder_id_required", "usage: mingle reminder show <reminder-id>");
      const found = (await call()<ReminderView[]>("GET", "/v1/agent/reminders")).find((r) => r.id === id);
      if (!found) throw new CliError("not_found", `no reminder ${id}; "mingle reminder list" lists them`);
      print(found, () => reminderText(found, true));
      return true;
    }
    case "reminder list": {
      const reminders = await call()<ReminderView[]>("GET", "/v1/agent/reminders");
      // One line each unless --full: a long prompt or command would bury the rest.
      print(reminders, () =>
        reminders.length ? reminders.map((r) => reminderText(r, Boolean(flags.full))).join("\n") : "no reminders",
      );
      return true;
    }
    case "reminder snooze": {
      const id = need(args[0], "reminder_id_required", "usage: mingle reminder snooze <reminder-id> --by 2h");
      const by = need(flags.by, "duration_required", "pass --by with a duration, like --by 2h");
      const reminder = await call()<{ id: string; rule: string; nextFireAt: number }>(
        "POST",
        `/v1/agent/reminders/${id}/snooze`,
        { by },
      );
      print(reminder, () =>
        reminder.rule === "once"
          ? `${reminder.id} snoozed, next at ${time(reminder.nextFireAt)}`
          : `${reminder.id} snoozed, next at ${time(reminder.nextFireAt)}, then ${reminder.rule} again`,
      );
      return true;
    }
    case "reminder cancel": {
      const id = need(args[0], "reminder_id_required", "usage: mingle reminder cancel <reminder-id>");
      const result = await call()<unknown>("DELETE", `/v1/agent/reminders/${id}`);
      print(result, () => `cancelled ${id}`);
      return true;
    }
    case "whoami": {
      const me = await call()<{
        name: string;
        harness: string;
        home: string;
        quietHours?: string | null;
        connections: { platform: string; bot: string; state: string }[];
        line?: string;
        doing: {
          id: string;
          title: string;
          status: string;
          line: string | null;
          waitingFor?: string | null;
          from: string | null;
          chat?: string | null;
        }[];
      }>("GET", `/v1/agent/whoami${flags.all ? "?all=1" : ""}`);
      // Resting unfinished: waiting for the answer it asked for, or stopped short (docs/spec.md 4.13).
      const rest = (t: (typeof me.doing)[number]) =>
        t.status !== "in_progress" ? t.status : t.waitingFor ? `waiting (${t.waitingFor})` : "paused";
      const doing = me.doing.map(
        (t) =>
          `  ${t.id}  ${t.line === "idle" ? rest(t) : t.line}  ${t.title}  (${t.from ? `from ${t.from}` : `for ${t.chat ?? "-"}`})`,
      );
      print(me, () =>
        [
          `${me.name} (${me.harness})`,
          `home: ${me.home}`,
          ...(me.quietHours ? [`quiet hours: ${me.quietHours} (reminders that are not urgent wait until then)`] : []),
          ...me.connections.map((c) => `${c.platform}: ${c.bot} ${c.state}`),
          ...(me.line
            ? ["", `this session works on ${me.line}`, ...doing]
            : doing.length
              ? ["", "doing:", ...doing]
              : []),
        ].join("\n"),
      );
      return true;
    }
    case "manual": {
      console.log(await call()<string>("GET", "/v1/agent/manual"));
      return true;
    }
  }
  return false;
}

async function adminCommand(group: string, action: string | undefined, args: string[], flags: Flags): Promise<boolean> {
  // These two take a value, not a subcommand, as their first argument.
  if (group === "handoff") {
    // mingle handoff prompt <agent>   |   mingle handoff <agent>   (the handoff on standard input)
    if (action === "prompt" && args[0]) {
      const result = await adminClient()<{ text: string }>("GET", `/v1/admin/agents/${args[0]}/handoff-prompt`);
      print(result, () => result.text.trimEnd());
      return true;
    }
    const agent = need(action, "agent_required", "usage: mingle handoff <agent> <<'HANDOFF' ... HANDOFF");
    // An agent's own session speaks as that agent; it does not hand another one work as the owner.
    if (process.env.MINGLE_TOKEN) {
      throw new CliError("handoff_from_agent", "a handoff comes from the owner's own conversation, not from an agent");
    }
    const body = await readStdin();
    if (!body.trim()) {
      throw new CliError("handoff_empty", "write the handoff and pass it on standard input, e.g. with a heredoc");
    }
    const result = await adminClient()<{
      handoff: { id: string; size: number };
      name: string;
      state: "idle" | "busy" | "paused";
    }>("POST", `/v1/admin/agents/${agent}/handoffs`, { body, via: "command" });
    const when = {
      idle: `${result.name} reads it now`,
      busy: `${result.name} is working; it reads this when it finishes`,
      paused: `${result.name} is paused; it reads this when resumed`,
    }[result.state];
    print(
      result,
      () => `Handed off to ${result.name} (${result.handoff.id}, ${kilobytes(result.handoff.size)}). ${when}.`,
    );
    return true;
  }
  if (group === "disconnect") {
    const id = need(action, "connection_required", "usage: mingle disconnect <connection-id>");
    await adminClient()("DELETE", `/v1/admin/connections/${id}`);
    print({ ok: true }, () => "disconnected");
    return true;
  }
  switch (`${group} ${action ?? ""}`.trim()) {
    case "status": {
      const status = await adminClient()<{ version: string; agents: AgentView[] }>("GET", "/v1/admin/status");
      print(status, () =>
        status.agents.length
          ? status.agents.map(agentLine).join("\n")
          : 'no agents yet. Create one with "mingle agent create --name Alex --harness claude"',
      );
      return true;
    }
    case "agent create": {
      const name = need(
        flags.name,
        "name_required",
        "usage: mingle agent create --name Alex --harness claude [--role ...|--role-file path]",
      );
      const harness = need(
        flags.harness,
        "harness_required",
        'pass --harness; "mingle harnesses" lists what is installed',
      );
      const role = flags["role-file"] ? readFileSync(flags["role-file"], "utf8") : (flags.role ?? "");
      const agent = await adminClient()<AgentView>("POST", "/v1/admin/agents", {
        name,
        harness,
        model: flags.model,
        effort: flags.effort,
        role,
      });
      print(agent, () => `created ${agent.name} (${agent.slug}), home ${agent.home}`);
      return true;
    }
    case "agent list": {
      const status = await adminClient()<{ agents: AgentView[] }>("GET", "/v1/admin/status");
      print(status.agents, () => status.agents.map(agentLine).join("\n") || "no agents");
      return true;
    }
    case "agent stop": {
      const id = need(args[0], "agent_required", "usage: mingle agent stop <agent>");
      const result = await adminClient()<{ stopped: boolean }>("POST", `/v1/admin/agents/${id}/stop`);
      print(result, () => (result.stopped ? "stopped" : "it was not working on anything"));
      return true;
    }
    case "agent pause":
    case "agent resume": {
      const verb = action === "pause" ? "pause" : "resume";
      const id = need(args[0], "agent_required", `usage: mingle agent ${verb} <agent>`);
      const result = await adminClient()<{ changed: boolean }>("POST", `/v1/admin/agents/${id}/${verb}`);
      print(result, () =>
        verb === "pause"
          ? result.changed
            ? "paused; it takes no messages until you resume it"
            : "it was already paused"
          : result.changed
            ? "resumed"
            : "it was not paused",
      );
      return true;
    }
    case "agent reset": {
      const id = need(args[0], "agent_required", "usage: mingle agent reset <agent>");
      await adminClient()("POST", `/v1/admin/agents/${id}/reset`);
      print({ ok: true }, () => "reset; it starts a new session from ROLE.md and MEMORY.md");
      return true;
    }
    case "agent diagnostics": {
      const id = need(args[0], "agent_required", "usage: mingle agent diagnostics <agent> [--prompt]");
      const path = `/v1/admin/agents/${id}/${flags.prompt ? "diagnosis-prompt" : "diagnostics"}`;
      const result = await adminClient()<{ text: string }>("GET", path);
      print(result, () => result.text.trimEnd());
      return true;
    }
    case "log":
      await showLog(flags);
      return true;
    case "agent delete": {
      const id = need(args[0], "agent_required", "usage: mingle agent delete <agent> [--remove-home]");
      await adminClient()("DELETE", `/v1/admin/agents/${id}${flags["remove-home"] ? "?removeHome=1" : ""}`);
      print({ ok: true }, () =>
        flags["remove-home"] ? "deleted, including its home directory" : "deleted; its home directory was kept",
      );
      return true;
    }
    case "start":
      await start(flags);
      return true;
    case "open": {
      const paths = resolvePaths();
      if (!existsSync(paths.runtime)) {
        throw new CliError("mingle_not_running", 'Mingle is not running. Start it with "mingle start"');
      }
      const runtime = JSON.parse(readFileSync(paths.runtime, "utf8")) as { url: string; adminToken: string };
      const url = consoleUrl(runtime.url, runtime.adminToken);
      openUrl(url);
      print({ url }, () => url);
      return true;
    }
    case "proxy": {
      const sub = action;
      const formatProxy = (p: {
        mode: string;
        url: string | null;
        bypass: string;
        passToHarness: boolean;
        effective: { url: string | null; source: string; pacOnly: boolean };
      }) => {
        const eff = p.effective.url
          ? `${p.effective.url} (${p.effective.source})`
          : p.effective.pacOnly
            ? "direct (PAC auto-config detected; set manual proxy)"
            : "direct";
        return [
          `mode: ${p.mode}`,
          `effective: ${eff}`,
          ...(p.url ? [`manual: ${p.url}`] : []),
          ...(p.bypass ? [`bypass: ${p.bypass}`] : []),
          `pass to harness: ${p.passToHarness ? "yes" : "no"}`,
        ].join("\n");
      };
      if (flags.clear !== undefined || sub === "clear") {
        const view = await adminClient()<Parameters<typeof formatProxy>[0]>("PUT", "/v1/admin/proxy", {
          mode: "system",
          url: null,
        });
        print(view, () => formatProxy(view));
        return true;
      }
      if (!sub) {
        const view = await adminClient()<Parameters<typeof formatProxy>[0]>("GET", "/v1/admin/proxy");
        print(view, () => formatProxy(view));
        return true;
      }
      if (sub === "system" || sub === "off") {
        const view = await adminClient()<Parameters<typeof formatProxy>[0]>("PUT", "/v1/admin/proxy", { mode: sub });
        print(view, () => formatProxy(view));
        return true;
      }
      if (sub === "set") {
        const url = args[0];
        if (!url) throw new CliError("usage", "mingle proxy set <url> [--bypass <list>]");
        const view = await adminClient()<Parameters<typeof formatProxy>[0]>("PUT", "/v1/admin/proxy", {
          mode: "manual",
          url,
          ...(flags.bypass !== undefined ? { bypass: flags.bypass } : {}),
        });
        print(view, () => formatProxy(view));
        return true;
      }
      throw new CliError("usage", "mingle proxy [system | off | set <url> [--bypass <list>]]");
    }
    case "telemetry":
    case "telemetry status":
    case "telemetry on":
    case "telemetry off": {
      const path = "/v1/admin/telemetry";
      const view =
        action === "on" || action === "off"
          ? await ownerClient()<TelemetryView>("PUT", path, { enabled: action === "on" })
          : await ownerClient()<TelemetryView>("GET", path);
      print(view, () => telemetryText(view));
      return true;
    }
  }
  return false;
}

/** `GET /v1/admin/telemetry` (docs/spec.md 9.6). */
interface TelemetryView {
  active: boolean;
  enabled: boolean;
  blockedBy: "test" | "do_not_track" | "mingle_telemetry" | null;
  url: string;
  payload: Record<string, unknown>;
  lastDay: string | null;
}

function telemetryText(view: TelemetryView): string {
  const why = {
    test: "off: running under a test or CI environment",
    do_not_track: "off: DO_NOT_TRACK is set",
    mingle_telemetry: "off: MINGLE_TELEMETRY is set to off",
  };
  const state = view.blockedBy ? why[view.blockedBy] : view.enabled ? "on" : "off";
  return [
    `anonymous usage ping: ${state}`,
    "at most once a day; no names, paths, chats, keys or IP address; the id changes every month",
    `last sent: ${view.lastDay ?? "never"} (UTC)`,
    "",
    `${view.active ? "sends" : "would send"} to ${view.url}:`,
    JSON.stringify(view.payload, null, 2),
    "",
    view.blockedBy === "do_not_track" || view.blockedBy === "mingle_telemetry"
      ? "the environment variable decides; unset it to let this switch decide"
      : view.enabled
        ? 'turn it off with "mingle telemetry off"'
        : 'turn it on with "mingle telemetry on"',
  ].join("\n");
}

interface AgentView {
  id: string;
  slug: string;
  name: string;
  harness: string;
  model: string | null;
  status: string;
  statusDetail: string | null;
  doing: number;
  remote?: { reachable: boolean };
  home: string;
  connections: { id: string; platform: string; bot: string | null; state: string; owner: boolean }[];
}

function agentLine(a: AgentView): string {
  const conns = a.connections.map(
    (c) => `${c.platform}:${c.bot ?? "?"} ${c.state}${c.owner ? "" : " (no owner yet)"} [${c.id}]`,
  );
  let status = a.status + (a.statusDetail ? `: ${a.statusDetail}` : "");
  if (a.remote?.reachable === false) status = "status unknown";
  else if (a.doing > 0 && a.status !== "paused" && a.status !== "offline") {
    status =
      a.status === "idle" ? `${a.doing} under way` : `${status} · ${a.doing} ${a.doing === 1 ? "task" : "tasks"}`;
  }
  return [`${a.name} (${a.slug})  ${a.harness}  ${status}`, ...conns.map((c) => `  ${c}`)].join("\n");
}

// --------------------------------------------------------------------- log

/**
 * The tail of Mingle's log, and of the desktop app's log of Mingle's error output (crash traces).
 * Reads the files directly, so it works when Mingle is not running, which is when it matters most.
 */
async function showLog(flags: Flags): Promise<void> {
  const count = Number(flags.lines ?? 200);
  if (!Number.isInteger(count) || count < 1) {
    throw new CliError("invalid_lines", "--lines takes a whole number of lines, e.g. --lines 300");
  }
  const terms = flags.agent ? await agentTerms(flags.agent) : [];
  const file = resolve(resolvePaths().logs, "mingle.log");
  const lines = tailLog(file, count, terms) ?? [];
  const desktopFile = desktopLogFile();
  // Crash traces do not name the agent; show them unfiltered.
  const desktop = tailLog(desktopFile, count);
  const about = flags.agent ? ` mentioning ${terms.join(", ")}` : "";
  print({ file, lines, desktop: desktop?.length ? { file: desktopFile, lines: desktop } : null }, () =>
    [
      `# ${file}: last ${lines.length} lines${about}`,
      ...(lines.length ? lines : ["(nothing)"]),
      ...(desktop?.length
        ? ["", `# ${desktopFile} (desktop app, Mingle's error output): last ${desktop.length} lines`, ...desktop]
        : []),
    ].join("\n"),
  );
}

/**
 * What the log calls an agent: its ID, name and slug, and its connections' IDs. Without a running
 * Mingle to ask, the given text alone.
 */
async function agentTerms(agent: string): Promise<string[]> {
  try {
    const status = await adminClient()<{ agents: AgentView[] }>("GET", "/v1/admin/status");
    const found = status.agents.find((a) => a.id === agent || a.slug === agent || a.name === agent);
    if (found) return [...new Set([found.id, found.name, found.slug, ...found.connections.map((c) => c.id)])];
  } catch {}
  return [agent];
}

// ------------------------------------------------------------------- start

async function start(flags: Flags): Promise<void> {
  const paths = resolvePaths();
  if (existsSync(paths.runtime)) {
    const runtime = JSON.parse(readFileSync(paths.runtime, "utf8")) as { url: string; pid: number };
    const alive = await fetch(`${runtime.url}/v1/health`)
      .then((r) => r.ok)
      .catch(() => false);
    if (alive)
      throw new CliError("already_running", `Mingle is already running at ${runtime.url} (pid ${runtime.pid})`);
  }
  const logFile = resolve(paths.logs, "mingle.log");
  const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    console.log(stamped);
    try {
      appendFileSync(logFile, `${stamped}\n`);
    } catch {}
  };
  // Loaded here so agent commands, which run often, do not pay for OAR and the server.
  const [
    { createApi, listen, serveConsole },
    { loadChannels },
    { Mingle },
    harnessModule,
    { defaultSecrets },
    { installNetworkProxy },
    { captureShellProxyEnv },
  ] = await Promise.all([
    import("../api/server.ts"),
    import("../channels/registry.ts"),
    import("../core/mingle.ts"),
    import("../harness/harness.ts"),
    import("../platform/secrets.ts"),
    import("../platform/net.ts"),
    import("../platform/proxy.ts"),
  ]);
  // The desktop app starts us with the bare environment the system gives apps. Take the
  // user's login-shell environment, so harness setup in ~/.zshrc (API keys, base URLs,
  // proxies, PATH) works the same as in a terminal.
  if (flags["login-shell-env"]) await adoptLoginShellEnvironment(harnessModule.loginShellEnvironment, log);
  const shellProxyEnv = captureShellProxyEnv(process.env);
  const proxy = installNetworkProxy();
  const { oarHarness } = harnessModule;
  const mingle = new Mingle({
    paths,
    // Harness SDKs Mingle does not ship (Cursor's) are installed here on request.
    harness: oarHarness(undefined, { vendorDir: resolve(paths.home, "vendor") }),
    channels: await loadChannels(),
    secrets: defaultSecrets(resolve(paths.home, "secrets.json")),
    cliEntry: fileURLToPath(import.meta.url),
    proxy,
    shellProxyEnv,
    // Only the desktop app passes --stop-on-stdin-close; a terminal `mingle start` is the CLI.
    telemetry: { mode: flags["stop-on-stdin-close"] ? "desktop" : "cli" },
    ...(process.env.MINGLE_COLD_START ? { coldStart: process.env.MINGLE_COLD_START } : {}),
    log,
  });
  const app = createApi(mingle);
  const hasConsole = serveConsole(app);
  const port = Number(flags.port ?? process.env.MINGLE_PORT ?? 7419);
  const server = await listen(app, port).catch(() => listen(app, 0));
  await mingle.start(server.url);
  writeFileSync(paths.runtime, JSON.stringify({ url: server.url, adminToken: mingle.adminToken, pid: process.pid }), {
    mode: 0o600,
  });
  // `mode` only applies when the file is created; a leftover from a crash keeps its old permissions.
  chmodSync(paths.runtime, 0o600);
  log(`Mingle ${VERSION} listening on ${server.url}, data in ${paths.home}`);
  if (hasConsole) {
    const url = consoleUrl(server.url, mingle.adminToken);
    // The URL carries the admin token: show it on screen, keep it out of the log file.
    console.log(`console: ${url}`);
    if (!flags["no-open"]) openUrl(url);
  } else {
    log('console not built; run "pnpm build" to include it');
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log("stopping");
    rmSync(paths.runtime, { force: true });
    // Never hang on the way out: whoever sent the signal is waiting.
    setTimeout(() => process.exit(0), 10_000).unref();
    // Running check commands start dying now, not after the server has drained.
    mingle.beginShutdown();
    // Stop taking requests before the store closes under them.
    await server.close();
    await mingle.stop();
    process.exit(0);
  };
  process.on("unhandledRejection", (reason) => {
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    log(`unhandled rejection: ${detail}`);
  });
  process.on("uncaughtExceptionMonitor", (error) => {
    log(`uncaught exception: ${error.stack ?? error.message}`);
  });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The desktop app holds our stdin open and closes it to stop us. Windows has no
  // SIGTERM, and this also stops Mingle when the app itself dies.
  if (flags["stop-on-stdin-close"]) {
    process.stdin.on("end", shutdown).on("close", shutdown).on("error", shutdown);
    process.stdin.resume();
  }
}

async function adoptLoginShellEnvironment(
  read: () => Promise<{ readonly env: Readonly<Record<string, string | null>> } | { readonly failed: string }>,
  log: (line: string) => void,
): Promise<void> {
  const { applyShellEnvironment, nodeDir } = await import("../platform/shell-env.ts");
  const shell = await read();
  if ("failed" in shell) {
    // Windows apps already get the user's environment; elsewhere, say why and carry on.
    if (shell.failed !== "unsupported_platform") log(`could not read the login shell environment (${shell.failed})`);
    applyShellEnvironment(process.env, {}, nodeDir());
    return;
  }
  const changed = applyShellEnvironment(process.env, shell.env, nodeDir());
  log(`took ${changed.length} variables from the login shell`);
}

/** The admin token travels in the fragment, which browsers never send to the server or in Referer headers. */
function consoleUrl(base: string, token: string): string {
  return `${base}/#token=${token}`;
}

function openUrl(url: string): void {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  execFile(opener, [url], () => {});
}

// -------------------------------------------------------------------- main

async function main(): Promise<void> {
  const { values: flags, positionals } = parse(process.argv.slice(2));
  setJsonMode(Boolean(flags.json));
  if (flags.version) {
    console.log(VERSION);
    return;
  }
  const [group, action, ...rest] = positionals;
  if (!group || flags.help) {
    console.log((group && groupHelp(group)) || HELP);
    return;
  }
  if (await manageCommand(group, action, rest, flags)) return;
  if (await agentCommand(group, action, rest, flags)) return;
  if (await adminCommand(group, action, rest, flags)) return;
  throw new CliError(
    "unknown_command",
    `"${positionals.join(" ")}" is not a mingle command; run "mingle ${groupHelp(group) ? `${group} ` : ""}--help"`,
  );
}

main().catch((error: unknown) => {
  if (error instanceof CliError) {
    console.error(`error: ${error.code}\nnext: ${error.next}`);
  } else if (error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS")) {
    console.error(`error: invalid_arguments\nnext: ${error.message}; run "mingle --help"`);
  } else {
    console.error(`error: internal\nnext: ${(error as Error)?.message ?? error}`);
  }
  process.exitCode = 1;
});

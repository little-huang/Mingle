import { type ReactNode, useEffect, useState } from "react";
import {
  type AgentView,
  api,
  type Conversation,
  type GroupView,
  type Hearing,
  type HearingSettings,
  type HearTier,
  hearingSettings,
  STAND_IN_WAITS,
  type StandIn,
  type StandInMode,
  type StandInWait,
} from "./api.ts";
import { ChevronIcon } from "./ChatApps.tsx";
import { errorText, type MessageKey, type Translate, useI18n } from "./i18n.ts";
import { PlatformIcon } from "./platforms.tsx";
import {
  BackIcon,
  Button,
  Group,
  GroupRow,
  Input,
  relativeTime,
  Section,
  Segmented,
  StatusDot,
  Textarea,
} from "./ui.tsx";

/** Collapsed past this many, as the decided groups on a bot's page are. */
const SHOWN = 6;
/** Bot turns in a row a group allows unless the owner changed it (migration 039). */
const BOT_TURNS_DEFAULT = 5;

const rowId = (chatId: string) => `group-${chatId}`;

/** Back from a group's page lands on its row in the list. */
export function focusGroupRow(chatId: string) {
  const row = document.getElementById(rowId(chatId));
  row?.scrollIntoView({ block: "center" });
  row?.focus({ preventScroll: true });
}

/**
 * The groups of an agent whose host lists them; an older one (an SSH host before 0.4.27) does not,
 * and its groups are those in the latest activity, which carry the same settings.
 */
export function groupsFrom(conversations: Conversation[] | null): GroupView[] {
  return (conversations ?? [])
    .filter((c) => c.chat.kind === "group")
    .map(
      (c): GroupView => ({
        chat: { id: c.chat.id, kind: "group", name: c.chat.name },
        platform: c.platform,
        connection: "",
        listen: c.listen,
        hearing: c.hearing,
        ...(c.botTurnLimit !== undefined ? { botTurnLimit: c.botTurnLimit } : {}),
        ...(c.groupProgress !== undefined ? { groupProgress: c.groupProgress } : {}),
        ...(c.standIn !== undefined ? { standIn: c.standIn } : {}),
        latestAt: c.latestAt,
      }),
    );
}

/**
 * Every group the agent is in (DESIGN.md "Agent · 设置 · 群聊"): one row each with how it listens
 * there, quiet groups too. A row opens the group's own page, where its settings live.
 */
export function GroupList({
  agent,
  groups,
  error,
  reveal,
  onOpen,
  onRetry,
}: {
  agent: AgentView;
  groups: GroupView[] | null;
  error: boolean;
  /** The row to come back to: shown even when it sits past the fold. */
  reveal: string | null;
  onOpen: (chatId: string) => void;
  onRetry: () => void;
}) {
  const { t, locale } = useI18n();
  const [all, setAll] = useState(false);
  const hidden = groups && reveal ? groups.findIndex((g) => g.chat.id === reveal) >= SHOWN : false;
  const fold = groups && groups.length > SHOWN + 1 && !all && !hidden;
  const shown = groups ? (fold ? groups.slice(0, SHOWN) : groups) : [];
  // Nothing to say yet: no bot that can be in a group, and none it has been in.
  if (!groups?.length && !error && agent.connections.length === 0) return null;
  return (
    <Section title={t("groups.title")}>
      {error && !groups ? (
        <div className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-card px-4 py-3.5">
          <p className="min-w-0 flex-1 text-small text-ink2">{t("groups.failed")}</p>
          <Button small onClick={onRetry}>
            {t("agent.retry")}
          </Button>
        </div>
      ) : groups === null ? (
        <p className="px-1 text-small text-ink2">{t("groups.loading")}</p>
      ) : groups.length === 0 ? (
        <p className="rounded-card border border-line bg-card px-4 py-3.5 text-small text-ink2">
          {t("groups.none", { name: agent.name })}
        </p>
      ) : (
        <Group>
          {shown.map((g) => {
            const name = g.chat.name || t("chat.group");
            const summary = groupSummary(t, agent, g);
            const when = g.latestAt ? relativeTime(g.latestAt, locale) : null;
            const content = (
              <>
                <PlatformIcon platform={g.platform} size={32} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium" title={name}>
                    {name}
                  </span>
                  <span className="truncate text-small text-ink2" title={summary}>
                    {summary}
                  </span>
                </span>
                {when ? <span className="shrink-0 whitespace-nowrap text-caption text-ink3">{when}</span> : null}
              </>
            );
            return (
              <button
                key={g.chat.id}
                type="button"
                id={rowId(g.chat.id)}
                onClick={() => onOpen(g.chat.id)}
                className="flex min-h-[56px] w-full items-center gap-3 px-4 py-2.5 text-left transition-colors duration-[120ms] hover:bg-bg2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                {content}
                <ChevronIcon />
              </button>
            );
          })}
        </Group>
      )}
      {fold ? (
        <Button variant="ghost" small className="self-start" onClick={() => setAll(true)}>
          {t("access.showAll", { count: String(groups?.length ?? 0) })}
        </Button>
      ) : null}
      {error && groups ? <p className="px-1 text-caption text-red">{t("groups.failed")}</p> : null}
    </Section>
  );
}

/** The row's second line: how it listens there, at a glance. */
export function groupSummary(
  t: Translate,
  agent: AgentView,
  g: Pick<GroupView, "listen" | "hearing" | "botTurnLimit" | "groupProgress" | "standIn">,
) {
  const parts = [t(g.listen ? "groups.hearsAll" : "groups.atOnly")];
  if (g.standIn?.on) {
    parts.push(
      t("groups.standIn", {
        mode: t(`groups.standIn.${g.standIn.mode}`),
        wait: t(`standIn.wait.${waitOf(g.standIn.waitMs)}`),
      }),
    );
  }
  const hearing = g.listen ? g.hearing : null;
  if (hearing?.pace === "muted") parts.push(t("groups.muted", { name: agent.name }));
  else if (hearing?.pace === "every") parts.push(t("groups.every", { duration: duration(t, hearing.everyMs ?? 0) }));
  const settings = hearingSettings(hearing);
  if (settings) {
    parts.push(t("groups.tier", { tier: t(`listen.tier.${settings.tier ?? settings.defaultTier}`) }));
    if (settings.aliases.length) parts.push(t("groups.aliases", { count: String(settings.aliases.length) }));
  }
  // How it talks, where it differs from the default: what is usual goes without saying.
  if (g.groupProgress === false) parts.push(t("groups.noProgress"));
  if (g.botTurnLimit !== undefined && g.botTurnLimit !== BOT_TURNS_DEFAULT) {
    parts.push(t("groups.botTurns", { count: String(g.botTurnLimit) }));
  }
  return parts.join(" · ");
}

function duration(t: Translate, ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes % 1440 === 0) return t("listen.days", { count: String(minutes / 1440) });
  return minutes % 60 === 0
    ? t("listen.hours", { count: String(minutes / 60) })
    : t("line.minutes", { count: String(minutes) });
}

/**
 * One group, opened from the list: its settings grouped by what they are for. A page in place, as
 * a bot's page is; never a dialog.
 */
export function GroupPage({
  agent,
  group,
  onBack,
  onChanged,
}: {
  agent: AgentView;
  group: GroupView;
  onBack: () => void;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  const name = group.chat.name || t("chat.group");
  const platform = t(`platform.${group.platform}` as MessageKey);
  const bot = agent.connections.find((c) => c.id === group.connection)?.bot;
  return (
    <>
      <nav className="-mb-3 -ml-2.5">
        <Button variant="ghost" small onClick={onBack}>
          <BackIcon />
          {t("agent.tabSettings")}
        </Button>
      </nav>
      <section aria-label={name}>
        <Group>
          <div className="flex min-h-[56px] items-center gap-3 px-4 py-2.5">
            <PlatformIcon platform={group.platform} size={32} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium" title={name}>
                {name}
              </span>
              <span className="truncate text-small text-ink2">
                {[platform, t("chat.group"), ...(bot ? [bot] : [])].join(" · ")}
              </span>
            </span>
          </div>
        </Group>
      </section>
      <Section title={t("groups.listening")}>
        {group.listen === null ? (
          <Group>
            {group.standIn !== undefined ? (
              <StandInRows key={`s-${group.chat.id}`} agent={agent} chatId={group.chat.id} standIn={group.standIn} />
            ) : null}
            <GroupRow>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span>{t("groups.atOnly")}</span>
                <span className="text-small text-ink2">
                  {t("groups.atOnlyFixedText", { platform, name: agent.name })}
                </span>
              </span>
            </GroupRow>
          </Group>
        ) : (
          <HearingSettingsGroup
            key={group.chat.id}
            agent={agent}
            group={group}
            onChanged={onChanged}
            lead={
              group.standIn !== undefined ? (
                <StandInRows key={`s-${group.chat.id}`} agent={agent} chatId={group.chat.id} standIn={group.standIn} />
              ) : null
            }
          />
        )}
      </Section>
      {group.groupProgress !== undefined || group.botTurnLimit !== undefined ? (
        <Section title={t("groups.speaking")}>
          <Group>
            {group.groupProgress !== undefined ? (
              <ProgressRow
                key={`p-${group.chat.id}`}
                agentId={agent.id}
                chatId={group.chat.id}
                on={group.groupProgress}
              />
            ) : null}
            {group.botTurnLimit !== undefined ? (
              <BotTurnsRow key={`b-${group.chat.id}`} agent={agent} chatId={group.chat.id} limit={group.botTurnLimit} />
            ) : null}
          </Group>
        </Section>
      ) : null}
      <Section title={t("groups.threads")}>
        <Group>
          <GroupRow>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span>{t("groups.threadsFollow")}</span>
              <span className="text-small text-ink2">{t("groups.threadsFollowText")}</span>
            </span>
          </GroupRow>
        </Group>
      </Section>
      {group.note !== undefined ? (
        <NoteSection key={`n-${group.chat.id}`} agent={agent} chatId={group.chat.id} note={group.note} />
      ) : null}
    </>
  );
}

/**
 * The agent's note on this group (docs/spec.md 5.3 "聊天备注"): house rules it sees the first time
 * the group comes up in a conversation. Read in place; "Edit" turns it into a text box, saved with
 * "Save" or ⌘Return, Esc gives up. The agent can edit it too, so the page shows what is saved now.
 */
function NoteSection({ agent, chatId, note }: { agent: AgentView; chatId: string; note: string | null }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState(note);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => setSaved(note), [note]);
  const save = async (text: string | null) => {
    setSaving(true);
    setFailure(null);
    try {
      setSaved((await api.setChatNote(agent.id, chatId, text?.trim() ? text : null)).note);
      setDraft(null);
    } catch (error) {
      setFailure(errorText(t, error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Section title={t("groups.note")}>
      <Group>
        {draft === null ? (
          <GroupRow className="flex-wrap">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              {saved ? (
                <span className="selectable whitespace-pre-wrap break-words">{saved}</span>
              ) : (
                <span className="text-ink2">{t("groups.noteEmpty")}</span>
              )}
              <span className="text-small text-ink2">{t("groups.noteHint", { name: agent.name })}</span>
            </span>
            <Button small onClick={() => setDraft(saved ?? "")}>
              {saved ? t("agent.edit") : t("groups.noteAdd")}
            </Button>
          </GroupRow>
        ) : (
          <form
            className="flex flex-col gap-2 px-4 py-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!saving) void save(draft);
            }}
          >
            <Textarea
              aria-label={t("groups.note")}
              autoFocus
              disabled={saving}
              value={draft}
              placeholder={t("groups.notePlaceholder", { name: agent.name })}
              onChange={(e) => {
                setDraft(e.target.value);
                setFailure(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") setDraft(null);
              }}
            />
            <span className="flex flex-wrap items-center gap-2">
              <Button small type="submit" variant="primary" disabled={saving || draft === (saved ?? "")}>
                {t("agent.save")}
              </Button>
              <Button small disabled={saving} onClick={() => setDraft(null)}>
                {t("agent.cancel")}
              </Button>
              {saved ? (
                <Button small variant="ghost" className="ml-auto" disabled={saving} onClick={() => void save(null)}>
                  {t("groups.noteRemove")}
                </Button>
              ) : null}
            </span>
          </form>
        )}
        {failure ? (
          <p role="alert" className="px-4 pb-3 text-caption text-red">
            {failure}
          </p>
        ) : null}
      </Group>
    </Section>
  );
}

/**
 * Whether the agent hears everything said in this group, or only what is addressed to it, and under
 * that how fast it keeps up, the names the group calls it by and what it is doing there now
 * (docs/spec.md 4.2).
 */
function HearingSettingsGroup({
  agent,
  group,
  onChanged,
  lead,
}: {
  agent: AgentView;
  group: GroupView;
  onChanged: () => Promise<void> | void;
  /** Rows that come first in the card: handling mentions of the owner. */
  lead?: ReactNode;
}) {
  const { t } = useI18n();
  const chatId = group.chat.id;
  const [on, setOn] = useState(Boolean(group.listen));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // A read that brings another answer (the owner changed it elsewhere) wins once nothing is saving.
  useEffect(() => {
    if (!saving) setOn(Boolean(group.listen));
  }, [group.listen, saving]);
  // What a save answered: shown until the next read brings it back.
  const [hearing, setHearing] = useState(group.hearing);
  useEffect(() => setHearing(group.hearing), [group.hearing]);
  // Tier, names and status come from 0.4.7 on: a host on an older Mingle shows the switch and pace only.
  const settings = hearingSettings(hearing);
  const pace =
    !on || !hearing
      ? null
      : hearing.pace === "muted"
        ? t("listen.muted", { name: agent.name })
        : hearing.pace === "every"
          ? t("listen.every", { name: agent.name, duration: duration(t, hearing.everyMs ?? 0) })
          : hearing.slowedMs
            ? t("listen.slowed", { name: agent.name, duration: duration(t, hearing.slowedMs) })
            : null;
  const save = async (run: () => Promise<Hearing>) => {
    setSaving(true);
    setFailure(null);
    try {
      setHearing(await run());
      return true;
    } catch (error) {
      setFailure(errorText(t, error));
      return false;
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <Group>
        {lead}
        <GroupRow>
          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span>{t("listen.title")}</span>
              <span className="text-small text-ink2">{t(on ? "listen.on" : "listen.off", { name: agent.name })}</span>
            </span>
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-[var(--accent-btn)]"
              checked={on}
              disabled={saving}
              onChange={async (e) => {
                const next = e.target.checked;
                setOn(next);
                setSaving(true);
                setFailure(null);
                try {
                  await api.setListen(agent.id, chatId, next);
                } catch (error) {
                  setOn(!next);
                  setFailure(errorText(t, error));
                } finally {
                  setSaving(false);
                }
                // Turned on, the group's tier and names come with the next read.
                await onChanged();
              }}
            />
          </label>
        </GroupRow>
        {on && settings ? (
          <TierRow hearing={settings} saving={saving} onSave={save} agent={agent} chatId={chatId} />
        ) : null}
        {on && settings ? (
          <NamesRow hearing={settings} saving={saving} onSave={save} agent={agent} chatId={chatId} />
        ) : null}
        {on && settings && !pace ? (
          <GroupRow compact>
            <span className="flex min-w-0 flex-1 items-start gap-2 text-small text-ink2">
              <span className="flex h-[1lh] shrink-0 items-center">
                <StatusDot state={settings.live.length > 0 ? "idle" : "offline"} />
              </span>
              {settings.live.length > 0
                ? t("listen.live", { names: settings.live.join(t("listen.namesJoin")) })
                : t("listen.overhearing")}
            </span>
          </GroupRow>
        ) : null}
        {pace && hearing ? (
          <GroupRow className="flex-wrap">
            <span className="min-w-0 flex-1 basis-56 text-small text-ink2">{pace}</span>
            {hearing.pace !== "auto" ? (
              <Button small disabled={saving} onClick={() => void save(() => api.resetHearing(agent.id, chatId))}>
                {t("listen.reset")}
              </Button>
            ) : null}
          </GroupRow>
        ) : null}
      </Group>
      {failure ? <p className="-mt-1 px-1 text-caption text-red">{failure}</p> : null}
    </>
  );
}

/** The wait the owner picked, as one of the offered ones (an unknown one reads as the nearest). */
function waitOf(ms: number): StandInWait {
  return STAND_IN_WAITS.reduce((best, w) => (Math.abs(w - ms) < Math.abs(best - ms) ? w : best));
}

/**
 * Whether the agent handles what @-mentions the owner here (docs/spec.md 4.2 "替我处理"): the switch,
 * and once on, how long it leaves the owner and how it handles it. Greyed out where the chat app only
 * sends the bot what @s it.
 */
function StandInRows({ agent, chatId, standIn }: { agent: AgentView; chatId: string; standIn: StandIn | null }) {
  const { t } = useI18n();
  const [value, setValue] = useState<StandIn | null>(standIn);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // A read that brings another answer wins once nothing is saving.
  useEffect(() => {
    if (!saving) setValue(standIn);
  }, [standIn, saving]);
  const save = async (patch: Partial<StandIn>) => {
    if (!value || saving) return;
    const before = value;
    setValue({ ...value, ...patch });
    setSaving(true);
    setFailure(null);
    try {
      setValue(await api.setStandIn(agent.id, chatId, patch));
    } catch (error) {
      setValue(before);
      setFailure(errorText(t, error));
    } finally {
      setSaving(false);
    }
  };
  const on = Boolean(value?.on);
  const wait = waitOf(value?.waitMs ?? STAND_IN_WAITS[0]);
  const mode: StandInMode = value?.mode ?? "ask";
  return (
    <>
      <GroupRow className={value ? "flex-wrap" : "flex-wrap opacity-60"}>
        <label className={`flex min-w-0 flex-1 items-center gap-3 ${value ? "cursor-pointer" : ""}`}>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span>{t("standIn.title")}</span>
            <span className="text-small text-ink2">
              {value ? t("standIn.text", { name: agent.name }) : t("standIn.unsupported")}
            </span>
          </span>
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-[var(--accent-btn)]"
            checked={on}
            disabled={!value || saving}
            onChange={(e) => void save({ on: e.target.checked })}
          />
        </label>
        {failure ? (
          <p role="alert" className="w-full text-caption text-red">
            {failure}
          </p>
        ) : null}
      </GroupRow>
      {on ? (
        <GroupRow className="flex-wrap gap-y-2">
          <span className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
            <span>{t("standIn.wait")}</span>
            <span className="text-small text-ink2">{t(`standIn.waitText.${wait}`, { name: agent.name })}</span>
          </span>
          <Segmented
            label={t("standIn.wait")}
            value={String(wait)}
            options={STAND_IN_WAITS.map((w) => ({ value: String(w), label: t(`standIn.wait.${w}`) }))}
            onChange={(next) => {
              if (Number(next) !== wait) void save({ waitMs: Number(next) });
            }}
          />
        </GroupRow>
      ) : null}
      {on ? (
        <GroupRow className="flex-wrap gap-y-2">
          <span className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
            <span>{t("standIn.mode")}</span>
            <span className="text-small text-ink2">{t(`standIn.modeText.${mode}`, { name: agent.name })}</span>
          </span>
          <Segmented
            label={t("standIn.mode")}
            value={mode}
            options={(["ask", "answer"] as const).map((m) => ({ value: m, label: t(`standIn.mode.${m}`) }))}
            onChange={(next) => {
              if (next !== mode) void save({ mode: next });
            }}
          />
        </GroupRow>
      ) : null}
    </>
  );
}

type RowProps = {
  agent: AgentView;
  chatId: string;
  hearing: HearingSettings;
  saving: boolean;
  onSave: (save: () => Promise<Hearing>) => Promise<boolean>;
};

/** How fast it keeps up with a conversation: the owner's one knob on what hearing everything costs. */
function TierRow({ agent, chatId, hearing, saving, onSave }: RowProps) {
  const { t } = useI18n();
  const tier = hearing.tier ?? hearing.defaultTier;
  const tiers: HearTier[] = ["save", "balanced", "fast"];
  return (
    <GroupRow className="flex-wrap gap-y-2">
      <span className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <span>{t("listen.tier.title")}</span>
        <span className="text-small text-ink2">
          {t(`listen.tier.${tier}Text`)}
          {hearing.tier === null
            ? ` ${t(hearing.defaultTier === "fast" ? "listen.tier.smallDefault" : "listen.tier.bigDefault")}`
            : ""}
        </span>
      </span>
      <Segmented
        label={t("listen.tier.title")}
        value={tier}
        options={tiers.map((value) => ({ value, label: t(`listen.tier.${value}`) }))}
        onChange={(value) => {
          if (saving || value === tier) return;
          // The tier the group's size gives it is kept as "follow the size", so it moves with the group.
          void onSave(() => api.setHearTier(agent.id, chatId, value === hearing.defaultTier ? null : value));
        }}
      />
    </GroupRow>
  );
}

/** The names the group calls it by: its own, which stays, and the others, added and removed in place. */
function NamesRow({ agent, chatId, hearing, saving, onSave }: RowProps) {
  const { t } = useI18n();
  const [adding, setAdding] = useState<string | null>(null);
  const add = async () => {
    const name = adding?.trim();
    if (!name) return setAdding(null);
    if (await onSave(() => api.alias(agent.id, chatId, name, true))) setAdding(null);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5 px-4 py-3">
      <span>{t("listen.names.title")}</span>
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="max-w-full truncate rounded-full bg-bg3 px-2 py-0.5 text-caption text-ink2">{agent.name}</span>
        {hearing.aliases.map((alias) => (
          <span
            key={alias}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-line2 py-0.5 pr-1 pl-2 text-caption"
          >
            <span className="truncate">{alias}</span>
            <button
              type="button"
              aria-label={t("listen.names.remove", { name: alias })}
              disabled={saving}
              className="grid size-4 shrink-0 place-items-center rounded-full text-ink3 hover:bg-bg3 hover:text-ink disabled:opacity-45"
              onClick={() => void onSave(() => api.alias(agent.id, chatId, alias, false))}
            >
              ×
            </button>
          </span>
        ))}
        {adding === null ? (
          hearing.aliases.length < 8 ? (
            <button
              type="button"
              disabled={saving}
              className="text-caption font-medium text-accent hover:underline disabled:opacity-45"
              onClick={() => setAdding("")}
            >
              {t("listen.names.add")}
            </button>
          ) : null
        ) : (
          <form
            className="flex min-w-0 flex-wrap items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              void add();
            }}
          >
            <Input
              autoFocus
              aria-label={t("listen.names.new")}
              placeholder={t("listen.names.new")}
              maxLength={16}
              value={adding}
              className="h-7 w-36 text-small"
              onChange={(e) => setAdding(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setAdding(null);
              }}
            />
            <Button small variant="primary" type="submit" disabled={saving || !adding.trim()}>
              {t("listen.names.add")}
            </Button>
            <Button small variant="ghost" onClick={() => setAdding(null)}>
              {t("listen.names.cancel")}
            </Button>
          </form>
        )}
      </span>
      <span className="text-small text-ink2">{t("listen.names.caption")}</span>
    </div>
  );
}

/**
 * Whether the group sees a temporary progress message while the agent works (docs/spec.md 4.2).
 * Shown where the bot is connected and its chat app can show one.
 */
function ProgressRow({ agentId, chatId, on }: { agentId: string; chatId: string; on: boolean }) {
  const { t } = useI18n();
  const [checked, setChecked] = useState(on);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    if (!saving) setChecked(on);
  }, [on, saving]);
  return (
    <GroupRow className="flex-wrap">
      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span>{t("group.progress")}</span>
          <span className="text-small text-ink2">{t("group.progressHint")}</span>
        </span>
        <input
          type="checkbox"
          className="size-4 shrink-0 accent-[var(--accent-btn)]"
          disabled={saving}
          checked={checked}
          onChange={async (e) => {
            const next = e.target.checked;
            setChecked(next);
            setSaving(true);
            setFailure(null);
            try {
              setChecked((await api.setGroupProgress(agentId, chatId, next)).on);
            } catch (error) {
              setChecked(!next);
              setFailure(errorText(t, error));
            } finally {
              setSaving(false);
            }
          }}
        />
      </label>
      {failure ? (
        <p role="alert" className="w-full text-caption text-red">
          {failure}
        </p>
      ) : null}
    </GroupRow>
  );
}

/** How many bot turns in a row the agent answers here before it waits for a person (docs/spec.md 4.2). */
function BotTurnsRow({ agent, chatId, limit }: { agent: AgentView; chatId: string; limit: number }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState(limit);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => setSaved(limit), [limit]);
  const changed = draft !== null && Number(draft) !== saved;
  return (
    <form
      className="flex min-h-[52px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!changed || saving) return;
        setSaving(true);
        setFailure(null);
        try {
          setSaved((await api.setBotTurnLimit(agent.id, chatId, Number(draft))).limit);
          setDraft(null);
        } catch (error) {
          setFailure(errorText(t, error));
        } finally {
          setSaving(false);
        }
      }}
    >
      <label htmlFor={`bot-turns-${chatId}`} className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <span>{t("bots.limit")}</span>
        <span className="text-small text-ink2">{t("bots.hint", { name: agent.name })}</span>
      </label>
      <span className="flex shrink-0 items-center gap-2">
        {changed ? (
          <Button small type="submit" disabled={saving}>
            {t("agent.save")}
          </Button>
        ) : null}
        <Input
          id={`bot-turns-${chatId}`}
          type="number"
          min={1}
          max={100}
          step={1}
          required
          disabled={saving}
          value={draft ?? saved}
          className="w-20"
          onChange={(e) => {
            setDraft(e.target.value);
            setFailure(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setDraft(null);
          }}
        />
      </span>
      {failure ? (
        <p role="alert" className="w-full text-caption text-red">
          {failure}
        </p>
      ) : null}
    </form>
  );
}

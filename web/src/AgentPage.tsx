import { memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentEnv } from "./AgentEnv.tsx";
import type { Navigate } from "./App.tsx";
import {
  type AccessRequest,
  type Activity,
  type AgentView,
  ApiError,
  api,
  type ConnectionView,
  type Conversation,
  type GroupView,
  type HandoffView,
  type Harness,
  type Reminder,
  type Task,
} from "./api.ts";
import { PrivateChat, prefetchChat } from "./Chat.tsx";
import {
  BotPage,
  ChatAppList,
  ChevronIcon,
  ClaimCode,
  connectionDetail,
  focusChatAppRow,
  ReconnectButton,
} from "./ChatApps.tsx";
import { fetchCached, peek, prefetchCached, reconcileList, remember, useCached } from "./cache.ts";
import { DingRulesPanel } from "./DingRulesPanel.tsx";
import { focusGroupRow, GroupList, GroupPage, groupsFrom } from "./Groups.tsx";
import { HandoffItem, HandoffSection } from "./Handoff.tsx";
import { errorText, type MessageKey, statusDetailText, useI18n } from "./i18n.ts";
import { ModelPicker } from "./NewAgent.tsx";
import { online, useOnline } from "./online.ts";
import { Profile } from "./Profile.tsx";
import { PlatformIcon } from "./platforms.tsx";
import { usePolling } from "./poll.ts";
import { OnlineRows } from "./Settings.tsx";
import { SshSetup, useSshHosts } from "./SshLocation.tsx";
import { KEYS, keysAria, onEscape, usePageShortcuts } from "./shortcuts.ts";
import { TaskPage } from "./TaskPage.tsx";
import {
  AgentStatusText,
  ApiKeyHint,
  Avatar,
  Button,
  copyText,
  ChevronIcon as DisclosureIcon,
  Group,
  GroupRow,
  HarnessIcon,
  Input,
  PageHeader,
  PauseIcon,
  PlayIcon,
  Problem,
  relativeTime,
  Section,
  Segmented,
  Select,
  SettingsIcon,
  Shortcut,
  Spinner,
  StatusDot,
  Step,
  Steps,
  shortDateTime,
  Textarea,
  ThreadIcon,
  Waiting,
} from "./ui.tsx";
import {
  checkFailureSummary,
  lineLabel,
  lineTagClass,
  personLabel,
  reminderStatus,
  stepLabel,
  taskStatus,
  type WorkDot,
} from "./work.ts";

type WorkData = { tasks: Task[]; reminders: Reminder[] };

type Tab = "activity" | "chat" | "rules" | "settings";
const TABS: readonly Tab[] = ["activity", "chat", "rules", "settings"];

export const AgentPage = memo(function AgentPage({
  agent,
  version,
  requestedTab,
  onNavigate,
  onChanged,
}: {
  agent: AgentView;
  version: string;
  /** A link or a notification opened a tab (or a task's page): each new request switches to it, once. */
  requestedTab?: { tab: Tab; task?: string } | undefined;
  onNavigate: Navigate;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  // The last activity and work seen for an agent show at once when its page opens again.
  const [conversations, setConversations] = useState<Conversation[] | null>(
    () => peek<Conversation[]>(`conversations:${agent.id}`) ?? null,
  );
  // Every message the activity holds, for what needs the owner and the getting-started card.
  const activity = useMemo(() => conversations?.flatMap((c) => c.messages) ?? null, [conversations]);
  const [work, setWork] = useState<WorkData | null>(() => peek<WorkData>(`work:${agent.id}`) ?? null);
  const [handoffs, setHandoffs] = useState<HandoffView[] | null>(
    () => peek<HandoffView[]>(`handoffs:${agent.id}`) ?? null,
  );
  const [activityError, setActivityError] = useState(false);
  const [workError, setWorkError] = useState(false);
  const activityPending = useRef(false);
  const workPending = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tab, setTab] = useState<Tab>(() => requestedTab?.tab ?? "activity");
  const [pendingDrafts, setPendingDrafts] = useState(0);
  useEffect(() => {
    let active = true;
    const pull = () => {
      void api
        .drafts(agent.id, "pending")
        .then((res) => {
          if (active) setPendingDrafts(res.pending);
        })
        .catch(() => {});
    };
    pull();
    const timer = setInterval(pull, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [agent.id]);
  // The task whose own page is open in place of the activity (docs/spec.md 4.13 "任务详情").
  const [taskId, setTaskId] = useState<string | null>(() => requestedTab?.task ?? null);
  // Back from a task to the message it was started from: that conversation opens at it.
  const [reveal, setReveal] = useState<{ chatId: string; messageId: string } | null>(null);
  const connectionsRef = useRef<HTMLElement>(null);
  const handoffRef = useRef<HTMLDivElement>(null);
  const [handoffRequest, setHandoffRequest] = useState(0);
  const [manageRequest, setManageRequest] = useState(0);
  const scrollerRef = useRef<HTMLDivElement>(null);
  // The bot whose own page is open in settings; null shows the settings list.
  const [bot, setBot] = useState<string | null>(null);
  const openBot = agent.connections.find((c) => c.id === bot);
  // Back from a bot's page lands on its row; a removed bot has no row to land on.
  const [backTo, setBackTo] = useState<string | null>(null);
  // The group whose own page is open in settings, and the group row to land on back from it.
  const [groupId, setGroupId] = useState<string | null>(null);
  const [groupBackTo, setGroupBackTo] = useState<string | null>(null);
  // Every group the agent is in, read while the settings show them (DESIGN.md "群聊").
  const groupsRead = useCached<GroupView[]>(tab === "settings" ? `groups:${agent.id}` : null, () =>
    api.groups(agent.id),
  );
  // A host on a Mingle from before the list (SSH, 0.4.26 and earlier): the groups in the latest activity.
  const groupsMissing = groupsRead.error instanceof ApiError && groupsRead.error.status === 404;
  const groups = groupsMissing ? groupsFrom(conversations) : groupsRead.value;
  const openGroup = groupId ? groups?.find((g) => g.chat.id === groupId) : undefined;
  const reloadGroups = groupsRead.reload;
  // A group's page shows what the agent is doing there now; the list only needs to stay current.
  usePolling(reloadGroups, groupId ? 2500 : 8000, tab === "settings" && !groupsMissing);

  // From the getting-started card: land on the handoff section of the settings.
  useLayoutEffect(() => {
    if (handoffRequest === 0) return;
    handoffRef.current?.scrollIntoView({ block: "start" });
    handoffRef.current?.focus({ preventScroll: true });
  }, [handoffRequest]);

  // From the side panel's Manage: land on the settings chat apps, even when already there.
  useLayoutEffect(() => {
    if (manageRequest === 0) return;
    connectionsRef.current?.scrollIntoView({ block: "start" });
    connectionsRef.current?.focus({ preventScroll: true });
  }, [manageRequest]);

  // A bot's page opens at its top; back on the list, its row is where the eye was.
  useLayoutEffect(() => {
    if (bot || groupId) scrollerRef.current?.scrollTo({ top: 0 });
  }, [bot, groupId]);
  useLayoutEffect(() => {
    if (!groupBackTo || groupId) return;
    focusGroupRow(groupBackTo);
    setGroupBackTo(null);
  }, [groupBackTo, groupId]);
  // A group not in the list may only be newer than the list read last: read again before deciding
  // it is gone (turned away, its bot removed) and its page has nothing left to show.
  const [groupGone, setGroupGone] = useState<string | null>(null);
  useEffect(() => {
    if (!groupId || !groups || openGroup) return;
    let current = true;
    void reloadGroups().finally(() => {
      if (current) setGroupGone(groupId);
    });
    return () => {
      current = false;
    };
  }, [groupId, groups, openGroup, reloadGroups]);
  useEffect(() => {
    if (!groupGone) return;
    if (groupGone === groupId && !openGroup) setGroupId(null);
    setGroupGone(null);
  }, [groupGone, groupId, openGroup]);
  useLayoutEffect(() => {
    if (!backTo || bot) return;
    focusChatAppRow(backTo);
    setBackTo(null);
  }, [backTo, bot]);
  // The bot was removed (here or elsewhere): its page has nothing left to show.
  useEffect(() => {
    if (bot && !openBot) setBot(null);
  }, [bot, openBot]);

  // Each resource guards itself: a slow call is not superseded by the next poll, and one
  // request in flight does not hold back the other resource. `fresh` lets a remount read
  // again even if a previous mount's read is still resolving; only the latest read caches.
  const includeHandoffs = tab !== "chat";
  const refreshActivity = useCallback(async () => {
    if (activityPending.current) return;
    activityPending.current = true;
    try {
      const [items, handed] = await Promise.all([
        fetchCached(`conversations:${agent.id}`, () => api.conversations(agent.id), true),
        includeHandoffs ? fetchCached(`handoffs:${agent.id}`, () => api.handoffs(agent.id), true) : null,
      ]);
      setConversations((prev) => reconcileList(prev, items, (c) => c.chat.id));
      if (handed !== null) setHandoffs((prev) => reconcileList(prev, handed, (h) => h.id));
      setActivityError(false);
    } catch {
      setActivityError(true);
    } finally {
      activityPending.current = false;
    }
  }, [agent.id, includeHandoffs]);
  const refreshWork = useCallback(async () => {
    if (workPending.current) return;
    workPending.current = true;
    try {
      const next = await fetchCached(`work:${agent.id}`, () => api.work(agent.id), true);
      setWork((prev) => {
        if (!prev || prev === next) return next;
        const tasks = reconcileList(prev.tasks, next.tasks, (item) => item.id);
        const reminders = reconcileList(prev.reminders, next.reminders, (item) => item.id);
        return tasks === prev.tasks && reminders === prev.reminders ? prev : { tasks, reminders };
      });
      setWorkError(false);
    } catch {
      setWorkError(true);
    } finally {
      workPending.current = false;
    }
  }, [agent.id]);
  /** The owner closed a task or cancelled a reminder: gone from the list at once, then read again. */
  const dropWork = useCallback(
    (kind: "tasks" | "reminders", id: string) => {
      setWork((current) => {
        if (!current) return current;
        const next =
          kind === "tasks"
            ? { ...current, tasks: current.tasks.filter((x) => x.id !== id) }
            : { ...current, reminders: current.reminders.filter((x) => x.id !== id) };
        return remember(`work:${agent.id}`, next);
      });
      void refreshWork();
    },
    [agent.id, refreshWork],
  );
  const refresh = useCallback(() => {
    void refreshActivity();
    void refreshWork();
  }, [refreshActivity, refreshWork]);

  // Switching to another agent starts from what was last seen for it.
  useEffect(() => {
    setConversations(peek<Conversation[]>(`conversations:${agent.id}`) ?? null);
    setWork(peek<WorkData>(`work:${agent.id}`) ?? null);
    setHandoffs(peek<HandoffView[]>(`handoffs:${agent.id}`) ?? null);
    setActivityError(false);
    setWorkError(false);
    setConfirmDelete(false);
    setPauseFailure(null);
    setNotice(null);
    setTab("activity");
    setManageRequest(0);
    setHandoffRequest(0);
    setBot(null);
    setBackTo(null);
    setGroupId(null);
    setGroupBackTo(null);
  }, [agent.id]);
  useEffect(() => {
    if (!requestedTab) return;
    setTab(requestedTab.tab);
    setTaskId(requestedTab.task ?? null);
  }, [requestedTab]);
  // A task's page opens in the main column, over the activity, from anywhere on the agent's page.
  const openTask = useCallback((id: string) => {
    setTab("activity");
    setBot(null);
    setGroupId(null);
    setReveal(null);
    setTaskId(id);
    scrollerRef.current?.scrollTo({ top: 0 });
  }, []);
  const closeTask = useCallback(() => setTaskId(null), []);
  const showMessage = useCallback((chatId: string, messageId: string) => {
    setTaskId(null);
    setReveal({ chatId, messageId });
  }, []);
  // Poll the active view briskly and ease off background tabs; ETag 304 keeps unchanged ticks free.
  usePolling(refreshActivity, tab === "activity" ? 2500 : 8000);
  usePolling(refreshWork, tab === "activity" ? 2500 : 6000);

  // A notice answers one click; it must not outlive what it describes.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(timer);
  }, [notice]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a notice belongs to the tab it was shown on
  useEffect(() => setNotice(null), [tab]);

  const busy = agent.status === "thinking" || agent.status === "working";
  const stop = async () => {
    try {
      const { stopped } = await api.stop(agent.id);
      setNotice(t(stopped ? "agent.stopped" : "agent.idleNothing"));
    } catch (error) {
      setNotice(errorText(t, error));
    }
  };
  usePageShortcuts({
    // The previous or next tab, stopping at the ends as macOS tabs do.
    tab: (direction) =>
      setTab(
        (current) => TABS[Math.max(0, Math.min(TABS.length - 1, TABS.indexOf(current) + (direction ? 1 : -1)))] as Tab,
      ),
    stop: () => {
      if (busy) void stop();
    },
  });
  const paused = agent.status === "paused";
  const [switching, setSwitching] = useState(false);
  const [pauseFailure, setPauseFailure] = useState<string | null>(null);
  // The settings row answers in place, where the click was: it already reads "paused" or not, and
  // a failure shows under it. The top notice is only for the paused card, which sits up there.
  const setPaused = async (pause: boolean, from: "card" | "row" = "card") => {
    setSwitching(true);
    setPauseFailure(null);
    try {
      await (pause ? api.pause(agent.id) : api.resume(agent.id));
      if (from === "card") setNotice(t(pause ? "agent.pausedNotice" : "agent.resumed", { name: agent.name }));
    } catch (error) {
      if (from === "row") setPauseFailure(errorText(t, error));
      else setNotice(errorText(t, error));
    } finally {
      setSwitching(false);
    }
    await onChanged();
    refresh();
  };
  const retry = useCallback(
    async (ids: string[]) => {
      try {
        const { retried, offline } = await api.retry(agent.id, ids);
        const bots = agent.connections
          .filter((c) => offline.includes(c.id))
          .map((c) => c.bot ?? t(`platform.${c.platform}` as MessageKey));
        setNotice(
          retried.length > 0
            ? t("agent.retrying", { count: String(retried.length), name: agent.name })
            : bots.length > 0
              ? t("agent.retryOffline", { bot: bots.join(", ") })
              : t("agent.retryNothing"),
        );
      } catch (error) {
        setNotice(errorText(t, error));
      }
      refresh();
    },
    [agent.connections, agent.id, agent.name, refresh, t],
  );
  const ignore = useCallback(
    async (ids: string[]) => {
      try {
        const { ignored } = await api.ignore(agent.id, ids);
        const changed = new Set(ignored);
        setConversations(
          (items) =>
            items?.map((c) => ({
              ...c,
              messages: c.messages.map((m) => (changed.has(m.id) ? { ...m, state: "ignored" } : m)),
            })) ?? null,
        );
        setNotice(
          ignored.length ? t("agent.ignoredNotice", { count: String(ignored.length) }) : t("agent.ignoreUnchanged"),
        );
      } catch (error) {
        setNotice(errorText(t, error));
      }
      refresh();
    },
    [agent.id, refresh, t],
  );
  const decide = useCallback(
    async (request: AccessRequest, access: "allowed" | "blocked") => {
      const name = requestName(t, request);
      try {
        await api.setAccess(agent.id, request.kind, request.id, access);
        setNotice(t(access === "allowed" ? "needs.allowed" : "needs.declined", { name, agent: agent.name }));
      } catch (error) {
        setNotice(errorText(t, error));
      }
      await onChanged();
      refresh();
    },
    [agent.id, agent.name, onChanged, refresh, t],
  );
  const connect = useCallback(() => onNavigate({ kind: "connect", slug: agent.slug }), [agent.slug, onNavigate]);
  const openChatTab = useCallback(() => setTab("chat"), []);
  // From a group in the activity: straight to its settings page.
  const openGroupSettings = useCallback((chatId: string) => {
    setTab("settings");
    setBot(null);
    setGroupId(chatId);
  }, []);
  const prefetchTab = useCallback(
    (next: Tab) => {
      if (next === "chat") {
        prefetchChat(agent.id);
      } else if (next === "settings") {
        prefetchCached(`env:${agent.id}`, () => api.env(agent.id), 10_000);
        prefetchCached("harnesses", api.harnesses, 15_000);
        prefetchCached(`contacts:${agent.id}`, () => api.contacts(agent.id), 10_000);
        prefetchCached(`groups:${agent.id}`, () => api.groups(agent.id), 10_000);
      } else {
        prefetchCached(`conversations:${agent.id}`, () => api.conversations(agent.id));
        prefetchCached(`handoffs:${agent.id}`, () => api.handoffs(agent.id));
        prefetchCached(`work:${agent.id}`, () => api.work(agent.id));
      }
    },
    [agent.id],
  );
  const unansweredIds = useMemo(
    () => (activity ?? []).filter((m) => m.direction === "in" && m.state === "unanswered").map((m) => m.id),
    [activity],
  );
  const failedIds = useMemo(
    () => (activity ?? []).filter((m) => m.direction === "in" && m.state === "failed").map((m) => m.id),
    [activity],
  );
  const troubled = useMemo(
    () => agent.connections.filter((c) => c.state === "error" || c.state === "awaiting_approval"),
    [agent.connections],
  );

  // With no bot left, the side panel is where to add one again (the getting-started card is gone by then).
  const hasNeeds =
    agent.connections.length > 0 ||
    agent.hasReplied ||
    troubled.length > 0 ||
    agent.requests.length > 0 ||
    unansweredIds.length > 0 ||
    failedIds.length > 0;
  const needsYou = hasNeeds ? (
    <NeedsYou
      agent={agent}
      unanswered={unansweredIds}
      failed={failedIds}
      troubled={troubled}
      onRetry={retry}
      onIgnore={ignore}
      onDecide={decide}
      onConnect={connect}
      {...(!agent.remote ? { onProxySettings: () => onNavigate({ kind: "settings", focus: "network" }) } : {})}
    />
  ) : null;

  return (
    <>
      <PageHeader
        leading={<Avatar name={agent.name} src={agent.avatar} size={26} />}
        title={agent.name}
        meta={
          <AgentStatusText status={agent.status} doing={agent.doing} detail={agent.statusDetail} where={agent.remote} />
        }
        actions={
          <>
            <Segmented
              label={t("agent.view")}
              value={tab}
              onChange={setTab}
              onPrefetch={prefetchTab}
              // Each neighbour of the tab shown carries the key that goes to it.
              options={TABS.map((value, i) => {
                const step = i - TABS.indexOf(tab);
                const label =
                  value === "activity"
                    ? t("agent.tabActivity")
                    : value === "chat"
                      ? t("agent.tabChat")
                      : value === "rules"
                        ? pendingDrafts > 0
                          ? `${t("agent.tabRules")} (${pendingDrafts})`
                          : t("agent.tabRules")
                        : t("agent.tabSettings");
                return step === -1 || step === 1
                  ? { value, label, keys: KEYS.tab(step === 1 ? 1 : 0) }
                  : { value, label };
              })}
            />
            {busy ? (
              <Shortcut label={t("agent.stopHint")} keys={KEYS.stop} side="bottom">
                <Button small aria-keyshortcuts={keysAria(KEYS.stop)} onClick={stop}>
                  {t("agent.stop")}
                </Button>
              </Shortcut>
            ) : null}
          </>
        }
      />
      <div className="flex min-h-0 flex-1">
        {tab === "chat" ? (
          <PrivateChat
            agent={agent}
            top={
              agent.remote?.reachable === false || notice || paused || agent.status === "error" ? (
                <>
                  {agent.remote?.reachable === false ? <Unreachable id={agent.remote.id} onReady={onChanged} /> : null}
                  {notice ? <p className="rise text-small text-ink2">{notice}</p> : null}
                  {paused ? (
                    <PausedCard name={agent.name} disabled={switching} onResume={() => setPaused(false)} />
                  ) : null}
                  {agent.status === "error" ? <AgentError agent={agent} /> : null}
                </>
              ) : undefined
            }
            onRetry={retry}
            onIgnore={ignore}
          />
        ) : (
          <div ref={scrollerRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
            <div className="flex max-w-[680px] flex-col gap-7 px-6 py-6 md:px-8">
              {agent.remote?.reachable === false ? <Unreachable id={agent.remote.id} onReady={onChanged} /> : null}
              {notice ? <p className="rise -mb-3 text-small text-ink2">{notice}</p> : null}
              {paused ? <PausedCard name={agent.name} disabled={switching} onResume={() => setPaused(false)} /> : null}
              {agent.status === "error" ? <AgentError agent={agent} /> : null}

              {tab === "rules" ? (
                <DingRulesPanel
                  agent={agent}
                  chats={(conversations ?? []).map((c) => ({
                    id: c.chat.id,
                    name: c.chat.name,
                    kind: c.chat.kind,
                    platform: c.platform,
                  }))}
                  onPendingChange={setPendingDrafts}
                />
              ) : tab === "settings" && openBot ? (
                <BotPage
                  agent={agent}
                  connection={openBot}
                  onBack={() => {
                    setBackTo(openBot.id);
                    setBot(null);
                  }}
                  onChanged={() => {
                    void onChanged();
                    // A renamed person shows by the new name in the activity right away.
                    void refreshActivity();
                  }}
                />
              ) : tab === "settings" && groupId ? (
                openGroup ? (
                  <GroupPage
                    agent={agent}
                    group={openGroup}
                    onBack={() => {
                      setGroupBackTo(openGroup.chat.id);
                      setGroupId(null);
                    }}
                    onChanged={groupsMissing ? refreshActivity : reloadGroups}
                  />
                ) : (
                  <Waiting>{t("groups.loading")}</Waiting>
                )
              ) : tab === "settings" ? (
                <>
                  <Profile agent={agent} onSaved={onChanged} />
                  <RoleEditor agent={agent} onSaved={onChanged} />
                  <Brain agent={agent} version={version} onSaved={onChanged} />
                  <section
                    ref={connectionsRef}
                    aria-label={t("agent.chatApps")}
                    tabIndex={-1}
                    className="rounded-card focus:outline-2 focus:outline-offset-4 focus:outline-accent"
                  >
                    <ChatAppList
                      agent={agent}
                      onOpen={setBot}
                      onConnect={connect}
                      onChanged={() => {
                        void onChanged();
                        void refreshActivity();
                      }}
                    />
                  </section>
                  <GroupList
                    agent={agent}
                    groups={groups}
                    error={Boolean(groupsRead.error) && !groupsMissing}
                    reveal={groupBackTo}
                    onOpen={setGroupId}
                    onRetry={() => void reloadGroups()}
                  />
                  <AgentEnv agent={agent} />
                  <div ref={handoffRef} tabIndex={-1} className="rounded-card focus:outline-none">
                    <HandoffSection agent={agent} handoffs={handoffs} onSent={() => void refreshActivity()} />
                  </div>
                  <Section title={t("agent.lifecycle")}>
                    <Group>
                      <GroupRow className="flex-wrap">
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span>
                            {paused
                              ? t("agent.pausedTitle", { name: agent.name })
                              : t("agent.pauseTitle", { name: agent.name })}
                          </span>
                          <span className="text-caption text-ink2">
                            {paused
                              ? t("agent.pausedBody")
                              : busy
                                ? `${t("agent.pauseBody")} ${t("agent.pauseBusy")}`
                                : t("agent.pauseBody")}
                          </span>
                        </span>
                        {paused ? (
                          <Button small disabled={switching} onClick={() => setPaused(false, "row")}>
                            <PlayIcon />
                            {t("agent.resume")}
                          </Button>
                        ) : (
                          <Button small disabled={switching} onClick={() => setPaused(true, "row")}>
                            <PauseIcon />
                            {t("agent.pause")}
                          </Button>
                        )}
                        {pauseFailure ? <p className="w-full text-caption text-red">{pauseFailure}</p> : null}
                      </GroupRow>
                      <TidyRow agent={agent} onChanged={onChanged} />
                      {agent.quietHours !== undefined ? (
                        <QuietRow key={`q-${agent.id}`} agent={agent} window={agent.quietHours} />
                      ) : null}
                      {agent.maxLines !== undefined ? (
                        <MaxLinesRow key={`l-${agent.id}`} agent={agent} max={agent.maxLines} />
                      ) : null}
                      <ResetRow key={agent.id} agent={agent} busy={busy} disabled={switching} />
                      <DiagnosticsRow key={`d-${agent.id}`} agent={agent} />
                    </Group>
                  </Section>
                  <Section title={t("agent.home")}>
                    <Group>
                      <GroupRow>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span>{t("agent.homeTitle")}</span>
                          <span className="selectable truncate font-mono text-caption text-ink2" title={agent.home}>
                            {agent.home}
                          </span>
                        </span>
                        {!agent.remote ? (
                          <Button small onClick={() => api.openHome(agent.id)}>
                            {t("agent.openHome")}
                          </Button>
                        ) : null}
                      </GroupRow>
                      <DeleteRow
                        agent={agent}
                        confirming={confirmDelete}
                        onAsk={() => setConfirmDelete(true)}
                        onCancel={() => setConfirmDelete(false)}
                        onDeleted={async () => {
                          // Refresh first: with the old list, "home" would pick the deleted agent again.
                          await onChanged();
                          onNavigate({ kind: "home" }, { replace: true });
                        }}
                      />
                    </Group>
                  </Section>
                </>
              ) : taskId ? (
                <TaskPage
                  key={taskId}
                  agentId={agent.id}
                  taskId={taskId}
                  onBack={closeTask}
                  onShowMessage={showMessage}
                  onChanged={() => void refreshWork()}
                />
              ) : (
                <>
                  {!agent.hasReplied ? (
                    <GettingStarted
                      agent={agent}
                      heard={(activity ?? []).some((m) => m.direction === "in" && m.state !== "held")}
                      onConnect={connect}
                      onChanged={onChanged}
                      onHandoff={() => {
                        setTab("settings");
                        setBot(null);
                        setGroupId(null);
                        setHandoffRequest((n) => n + 1);
                      }}
                    />
                  ) : null}
                  {agent.connections.some((c) => c.state === "connected") ? <KeepOnline /> : null}
                  {/* Narrow windows have no right panel: what needs the person comes first. */}
                  {needsYou ? <div className="flex flex-col gap-7 min-[1140px]:hidden">{needsYou}</div> : null}
                  <Section title={t("agent.activity")}>
                    {activityError ? <LoadProblem title={t("agent.activityFailed")} onRetry={refreshActivity} /> : null}
                    {activity === null ? (
                      activityError ? null : (
                        <Waiting>{t("agent.activityLoading")}</Waiting>
                      )
                    ) : activity.length > 0 || (handoffs ?? []).length > 0 ? (
                      <ActivityList
                        key={agent.id}
                        agent={agent}
                        conversations={conversations ?? []}
                        handoffs={handoffs ?? []}
                        onRetry={retry}
                        onIgnore={ignore}
                        onOpenChat={openChatTab}
                        onOpenGroup={openGroupSettings}
                        onOpenTask={openTask}
                        reveal={reveal}
                      />
                    ) : activityError ? null : (
                      <div className="flex flex-col items-start gap-3 rounded-card border border-line bg-bg2 p-5">
                        <svg
                          width="28"
                          height="28"
                          viewBox="0 0 24 24"
                          fill="none"
                          className="text-ink2"
                          aria-hidden="true"
                        >
                          <path
                            d="M20 11.5a8 8 0 0 1-8 8H5l-3 2v-10a9 9 0 0 1 18 0Z"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinejoin="round"
                          />
                          <path d="M7 10h8M7 14h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                        </svg>
                        <div className="flex flex-col gap-1">
                          <h3 className="font-semibold">{t("agent.noActivity")}</h3>
                          <p className="text-small text-ink2">{t("agent.noActivityBody")}</p>
                          {agent.connections.length === 0 ? (
                            <p className="text-small text-ink2">{t("agent.noActivityConnect")}</p>
                          ) : null}
                        </div>
                        {agent.hasReplied && agent.connections.length === 0 ? (
                          <Button onClick={connect}>{t("start.connectAction")}</Button>
                        ) : null}
                      </div>
                    )}
                  </Section>
                  <div className="flex flex-col gap-7 min-[1140px]:hidden">
                    <Work
                      agentId={agent.id}
                      work={work}
                      error={workError}
                      onRetry={refreshWork}
                      onDropped={dropWork}
                      selected={tab === "activity" ? taskId : null}
                      onOpen={openTask}
                    />
                  </div>
                </>
              )}
            </div>
          </div>
        )}
        <aside className="hidden w-[320px] shrink-0 flex-col gap-6 overflow-y-auto overscroll-contain border-l border-line bg-wing px-4 py-5 min-[1140px]:flex">
          {needsYou}
          {/* Settings lists the same bots with their controls; the panel glances at them only beside the activity. */}
          {tab === "activity" && agent.connections.length ? (
            <ChatAppsSummary
              agent={agent}
              onManage={(connectionId) => {
                setTab("settings");
                setGroupId(null);
                setBot(connectionId ?? null);
                if (!connectionId) setManageRequest((n) => n + 1);
              }}
            />
          ) : null}
          <Work
            agentId={agent.id}
            work={work}
            error={workError}
            onRetry={refreshWork}
            onDropped={dropWork}
            selected={tab === "activity" ? taskId : null}
            onOpen={openTask}
          />
        </aside>
      </div>
    </>
  );
});

/** Until the agent has answered someone: the steps that get it there, and where it is. */
function GettingStarted({
  agent,
  heard,
  onConnect,
  onChanged,
  onHandoff,
}: {
  agent: AgentView;
  heard: boolean;
  onConnect: () => void;
  onChanged: () => Promise<void> | void;
  onHandoff: () => void;
}) {
  const { t } = useI18n();
  const connected = agent.connections.find((c) => c.state === "connected");
  // A bot that does not know its owner yet: claiming it is how to say hello, or the first message waits.
  const unclaimed = agent.connections.find((c) => c.state === "connected" && c.claim);
  const any = agent.connections.length > 0;
  return (
    <section className="flex flex-col gap-4 rounded-card border border-line bg-card px-5 py-4 shadow-card">
      <div className="flex flex-col gap-0.5">
        <h2 className="text-headline font-semibold">{t("start.title")}</h2>
        <p className="text-small text-ink2">{t("start.body", { name: agent.name })}</p>
      </div>
      <Steps>
        <Step n={1} state="done" title={t("start.created")} />
        <Step n={2} state={any ? "done" : "now"} title={t("start.connect")}>
          <p className="text-small text-ink2">{t("start.connectBody")}</p>
          <Button variant="primary" className="self-start" onClick={onConnect}>
            {t("start.connectAction")}
          </Button>
        </Step>
        <Step n={3} state={!any ? "later" : heard && !unclaimed ? "done" : "now"} title={t("start.say")}>
          {unclaimed ? (
            <ClaimCode connection={unclaimed} onChanged={onChanged} />
          ) : (
            <>
              <p className="text-small text-ink2">
                {connected ? t(`${connected.platform}.qr3` as MessageKey) : t("start.sayBody")}
              </p>
              {connected ? <Waiting>{t("start.waiting")}</Waiting> : <Waiting>{t("start.waitingConnection")}</Waiting>}
            </>
          )}
        </Step>
        <Step n={4} state={heard && !unclaimed ? "now" : "later"} title={t("start.reply")}>
          {agent.status === "paused" ? (
            <p className="text-small text-ink2">{t("start.replyPaused", { name: agent.name })}</p>
          ) : agent.status === "error" ? (
            <p className="text-small text-red">{t("start.replyFailed", { name: agent.name })}</p>
          ) : !connected ? (
            <p className="text-small text-ink2">{t("start.replyDisconnected")}</p>
          ) : agent.status === "thinking" || agent.status === "working" ? (
            <Waiting>{t("start.replying", { name: agent.name })}</Waiting>
          ) : (
            <p className="text-small text-ink2">{t("start.replyIdle", { name: agent.name })}</p>
          )}
        </Step>
      </Steps>
      <p className="border-t border-line pt-3 text-small text-ink2">
        {t("handoff.startHint", { name: agent.name })}{" "}
        <button type="button" className="text-accent hover:underline" onClick={onHandoff}>
          {t("handoff.startAction", { name: agent.name })}
        </button>
      </p>
    </section>
  );
}

/**
 * A paused agent, on both tabs: what pausing means for the people who write to it, and the way
 * back. Not a problem box: the owner chose this, nothing is broken.
 */
function PausedCard({ name, disabled, onResume }: { name: string; disabled: boolean; onResume: () => void }) {
  const { t } = useI18n();
  return (
    <section
      aria-label={t("agent.pausedTitle", { name })}
      className="rise flex flex-col gap-3 rounded-card border border-line bg-bg2 px-4 py-3.5 sm:flex-row sm:items-start"
    >
      <PauseIcon className="mt-0.5 hidden text-ink2 sm:block" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h2 className="text-headline font-semibold wrap-anywhere">{t("agent.pausedTitle", { name })}</h2>
        <p className="text-small text-ink2">{t("agent.pausedBody")}</p>
      </div>
      <Button variant="primary" className="self-start" disabled={disabled} onClick={onResume}>
        <PlayIcon />
        {t("agent.resume")}
      </Button>
    </section>
  );
}

/** Failure classes the console explains; anything else shows the generic text. */
const FAILURES = ["auth", "quota", "billing", "model_unavailable", "busy", "input_too_large", "not_installed"] as const;

function failureKey(failure: string | null): (typeof FAILURES)[number] | "unknown" {
  if (failure === "rate_limited" || failure === "overloaded" || failure === "provider") return "busy";
  return (FAILURES as readonly string[]).includes(failure ?? "") ? (failure as (typeof FAILURES)[number]) : "unknown";
}

/** Why the agent stopped, in plain words and with the next step; the harness's own words underneath. */
function AgentError({ agent }: { agent: AgentView }) {
  const { t } = useI18n();
  if (agent.statusDetail) {
    const detail = statusDetailText(t, agent.statusDetail);
    if (detail !== agent.statusDetail) {
      return (
        <Problem title={t("failure.unknown.title" as MessageKey, { name: agent.name })} tone="red">
          <span className="selectable wrap-anywhere">{detail}</span>
        </Problem>
      );
    }
  }
  const key = failureKey(agent.statusFailure);
  const vars = { harness: agent.harnessName, name: agent.name };
  return (
    <Problem title={t(`failure.${key}.title` as MessageKey, vars)} tone="red">
      <p>{t(`failure.${key}.body` as MessageKey, vars)}</p>
      {key === "auth" ? <ApiKeyHint harness={agent.harness} /> : null}
      {agent.statusDetail ? (
        <p className="selectable mt-1 font-mono text-caption text-ink3 wrap-anywhere">{agent.statusDetail}</p>
      ) : null}
    </Problem>
  );
}

/**
 * Once an agent can be reached, the desktop app offers what keeps it reachable: opening at
 * login and staying awake on power (docs/spec.md 9.1). Shown until the person closes it.
 */
function KeepOnline() {
  const { t } = useI18n();
  const state = useOnline();
  if (!state || state.cardDismissed) return null;
  return (
    <Section
      title={t("online.title")}
      action={
        <Button small onClick={() => online.dismissCard()}>
          {t("online.done")}
        </Button>
      }
    >
      <p className="px-1 text-small text-ink2">{t("online.body")}</p>
      <Group>
        <OnlineRows state={state} notifications={false} />
      </Group>
      <p className="px-1 text-caption text-ink3">{t("online.later")}</p>
    </Section>
  );
}

const NeedsYou = memo(function NeedsYou({
  agent,
  unanswered,
  failed,
  troubled,
  onConnect,
  onRetry,
  onIgnore,
  onDecide,
  onProxySettings,
}: {
  agent: AgentView;
  unanswered: string[];
  failed: string[];
  troubled: ConnectionView[];
  onConnect: () => void;
  onRetry: (ids: string[]) => Promise<void>;
  onIgnore: (ids: string[]) => Promise<void>;
  onDecide: (request: AccessRequest, access: "allowed" | "blocked") => Promise<void>;
  onProxySettings?: () => void;
}) {
  const { t } = useI18n();
  // Retrying while the harness still fails only fails again; say so, but let the person try.
  const messageActions = (ids: string[]) => (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      <MessageActions onRetry={() => onRetry(ids)} onIgnore={() => onIgnore(ids)} />
      {agent.status === "error" ? <span className="text-caption text-ink3">{t("needs.retryFirst")}</span> : null}
    </div>
  );
  const items = [
    ...troubled.map((c) => (
      <Problem
        key={c.id}
        tone={c.state === "error" ? "red" : "amber"}
        title={`${c.bot ?? t(`platform.${c.platform}` as MessageKey)} · ${t(`connection.${c.state}` as MessageKey)}`}
      >
        {c.state === "error" ? (
          <>
            {connectionDetail(t, c)}
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <ReconnectButton connection={c} />
              {c.detail === "network" && onProxySettings ? (
                <button
                  type="button"
                  onClick={onProxySettings}
                  className="text-small font-medium text-accent hover:underline"
                >
                  {t("proxy.openSettings")}
                </button>
              ) : null}
            </div>
          </>
        ) : (
          t("connection.approvalHint")
        )}
      </Problem>
    )),
    ...agent.requests.map((r) => (
      <AccessRequestItem key={`${r.kind}:${r.id}`} agent={agent} request={r} onDecide={onDecide} />
    )),
    ...(failed.length > 0
      ? [
          <Problem key="failed" tone="red" title={t("needs.failed", { count: String(failed.length) })}>
            {t("needs.failedBody", { name: agent.name })}
            {messageActions(failed)}
          </Problem>,
        ]
      : []),
    ...(unanswered.length > 0
      ? [
          <Problem key="unanswered" title={t("needs.unanswered", { count: String(unanswered.length) })}>
            {t("needs.unansweredBody", { name: agent.name })}
            {messageActions(unanswered)}
          </Problem>,
        ]
      : []),
  ];
  // No bot left (the last one removed): nobody can reach the agent, so that comes first.
  if (agent.connections.length === 0 && agent.hasReplied) {
    items.unshift(
      <Problem key="no-bot" title={t("connection.none")}>
        <div className="mt-1">
          <Button small onClick={onConnect}>
            {t("start.connectAction")}
          </Button>
        </div>
      </Problem>,
    );
  }
  if (agent.connections.length === 0 && items.length === 0) return null;
  return (
    <Section title={t("needs.title")}>
      {items.length ? (
        <div className="flex flex-col gap-2">{items}</div>
      ) : (
        <p className="flex items-center gap-2 px-1 text-small text-ink2">
          <StatusDot state="connected" /> {t("needs.none")}
        </p>
      )}
    </Section>
  );
});

/** What to call a person or group asking to talk to the agent. */
function requestName(t: ReturnType<typeof useI18n>["t"], r: { kind: string; name: string | null }): string {
  return r.name ?? (r.kind === "group" ? t("chat.group") : t("needs.someone"));
}

/**
 * Someone new, or a new group, wrote to the agent where anyone can find it (docs/spec.md 4.7): who,
 * where, the first thing they sent, and the two answers. The agent sees nothing until then.
 */
function AccessRequestItem({
  agent,
  request,
  onDecide,
}: {
  agent: AgentView;
  request: AccessRequest;
  onDecide: (request: AccessRequest, access: "allowed" | "blocked") => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const platform = t(`platform.${request.platform}` as MessageKey);
  const title =
    request.kind === "contact"
      ? t("needs.dmRequest", { name: request.name ?? t("needs.someone"), agent: agent.name })
      : request.name
        ? t("needs.groupRequest", { name: request.name, agent: agent.name })
        : t("needs.groupRequestUnnamed", { agent: agent.name });
  const answer = async (access: "allowed" | "blocked") => {
    setBusy(true);
    try {
      await onDecide(request, access);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Problem title={title}>
      <p className="flex min-w-0 items-center gap-1.5 text-caption text-ink3">
        <PlatformIcon platform={request.platform} size={14} />
        <span className="truncate">
          {platform}
          {request.count > 1 ? ` · ${t("needs.more", { count: String(request.count - 1) })}` : ""}
        </span>
      </p>
      <p className="selectable mt-1 line-clamp-3 wrap-anywhere text-ink">
        {request.kind === "group" && request.sender ? (
          <span className="text-ink2">{t("needs.groupSender", { name: request.sender })}</span>
        ) : null}
        {request.preview}
      </p>
      <p className="mt-1">
        {t(request.kind === "contact" ? "needs.dmRequestBody" : "needs.groupRequestBody", { agent: agent.name })}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button small variant="primary" disabled={busy} onClick={() => answer("allowed")}>
          {t("needs.allow")}
        </Button>
        <Button small disabled={busy} onClick={() => answer("blocked")}>
          {t("needs.decline")}
        </Button>
      </div>
    </Problem>
  );
}

/** The agent's bots at a glance, in the side panel. Each row opens that bot in settings. */
function ChatAppsSummary({ agent, onManage }: { agent: AgentView; onManage: (connectionId?: string) => void }) {
  const { t } = useI18n();
  return (
    <Section
      title={t("agent.chatApps")}
      action={
        <Button variant="ghost" small onClick={() => onManage()}>
          {t("agent.manage")}
        </Button>
      }
    >
      <Group>
        {agent.connections.map((c) => (
          <GroupRow key={c.id} className="min-h-[44px]" onClick={() => onManage(c.id)}>
            <PlatformIcon platform={c.platform} size={22} />
            <span className="min-w-0 flex-1 truncate">
              {c.bot ?? t(`platform.${c.platform}` as MessageKey)}
              {/* Two bots of one platform look alike: say whose each is. */}
              {c.ownerShared ? (
                <span className="text-ink3">
                  {" · "}
                  {c.ownerContact?.name ?? t("connection.ownerUnnamed")}
                </span>
              ) : null}
            </span>
            <StatusDot state={c.state} />
            <ChevronIcon />
          </GroupRow>
        ))}
      </Group>
    </Section>
  );
}

/** A failed load explains itself and offers a retry; it is not shown as an empty list. */
function LoadProblem({ title, onRetry }: { title: string; onRetry: () => Promise<void> }) {
  const { t } = useI18n();
  return (
    <Problem title={title}>
      <div className="flex flex-col items-start gap-2">
        <p>{t("agent.loadRetry")}</p>
        <Button small onClick={onRetry}>
          {t("agent.retry")}
        </Button>
      </div>
    </Problem>
  );
}

const Work = memo(function Work({
  agentId,
  work,
  error,
  onRetry,
  onDropped,
  selected,
  onOpen,
}: {
  agentId: string;
  work: WorkData | null;
  error: boolean;
  onRetry: () => Promise<void>;
  onDropped: (kind: "tasks" | "reminders", id: string) => void;
  /** The task whose page is open, shown selected. */
  selected?: string | null;
  /** Open a task's own page in the main column. */
  onOpen: (taskId: string) => void;
}) {
  const { t, locale } = useI18n();
  if (work === null) {
    return (
      <Section title={t("agent.work")}>
        {error ? (
          <LoadProblem title={t("agent.workFailed")} onRetry={onRetry} />
        ) : (
          <Waiting>{t("agent.workLoading")}</Waiting>
        )}
      </Section>
    );
  }
  return (
    <>
      {error ? <LoadProblem title={t("agent.workFailed")} onRetry={onRetry} /> : null}
      <Section title={t("agent.tasks")}>
        {work.tasks.length === 0 ? (
          <p className="px-1 text-small text-ink2">
            {t("agent.noTasks")}
            <span className="mt-1 block">{t("agent.noTasksBody")}</span>
          </p>
        ) : (
          <Group>
            {work.tasks.map((task) => {
              if (task.line) {
                return (
                  <LineRow
                    key={task.id}
                    agentId={agentId}
                    task={task}
                    selected={selected === task.id}
                    onOpen={() => onOpen(task.id)}
                    onDropped={() => onDropped("tasks", task.id)}
                    onChanged={() => void onRetry()}
                  />
                );
              }
              const status = taskStatus(task);
              return (
                <WorkRow
                  key={task.id}
                  selected={selected === task.id}
                  onOpen={() => onOpen(task.id)}
                  openLabel={t("line.open", { title: task.title })}
                  dot={status.dot}
                  dotLabel={t(status.labelKey)}
                  label={task.title}
                  action={t("task.close")}
                  actionLabel={t("task.closeLabel", { title: task.title })}
                  ask={t("task.closeAsk")}
                  confirm={t("task.closeYes")}
                  run={() => api.closeTask(agentId, task.id)}
                  onDone={() => onDropped("tasks", task.id)}
                  aside={
                    <span
                      className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-caption ${task.status === "done" ? "border border-line2 text-green" : "bg-bg3 text-ink2"}`}
                    >
                      {t(`task.${task.status}` as MessageKey)}
                    </span>
                  }
                />
              );
            })}
          </Group>
        )}
      </Section>
      <Section title={t("agent.reminders")}>
        {work.reminders.length === 0 ? (
          <p className="px-1 text-small text-ink2">
            {t("agent.noReminders")}
            <span className="mt-1 block">{t("agent.noRemindersBody")}</span>
          </p>
        ) : (
          <Group>
            {work.reminders.map((r) => {
              const status = reminderStatus(r);
              const failureSummary = r.check ? checkFailureSummary(t, r.check.failures, r.check.error) : null;
              const meta: { key: string; node: ReactNode }[] = [];
              if (r.nextFireAt) {
                meta.push({
                  key: "next",
                  node: r.check
                    ? t("agent.reminderNextCheck", { time: shortDateTime(r.nextFireAt, locale) })
                    : shortDateTime(r.nextFireAt, locale),
                });
              }
              if (r.check?.lastCheckedAt != null) {
                meta.push({
                  key: "checked",
                  node: (
                    <span className="text-ink3">
                      {t("agent.reminderLastChecked", { time: shortDateTime(r.check.lastCheckedAt, locale) })}
                    </span>
                  ),
                });
              }
              if (r.lastFiredAt) {
                meta.push({
                  key: "fired",
                  node: (
                    <span className="text-ink3">
                      {t("agent.reminderLastFired", { time: shortDateTime(r.lastFiredAt, locale) })}
                    </span>
                  ),
                });
              }
              return (
                <WorkRow
                  key={r.id}
                  dot={status.dot}
                  dotLabel={t(status.labelKey)}
                  label={r.body}
                  action={t("reminder.cancel")}
                  actionLabel={t("reminder.cancelLabel", { body: r.body })}
                  ask={t("reminder.cancelAsk")}
                  confirm={t("reminder.cancelYes")}
                  danger
                  run={() => api.cancelReminder(agentId, r.id)}
                  onDone={() => onDropped("reminders", r.id)}
                  detail={
                    <>
                      {meta.map((part, index) => (
                        <span key={part.key}>
                          {index > 0 ? <span className="text-ink3">{" · "}</span> : null}
                          {part.node}
                        </span>
                      ))}
                      {r.check ? (
                        <span className="selectable mt-0.5 block truncate font-mono text-ink3" title={r.check.command}>
                          <span className="sr-only">{t("agent.reminderCheck")} </span>
                          {r.check.command}
                        </span>
                      ) : null}
                      {failureSummary ? (
                        <span
                          className={`mt-0.5 block line-clamp-2 wrap-anywhere ${status.problem === "failing" ? "text-red" : "text-amber"}`}
                          title={failureSummary}
                        >
                          {failureSummary}
                        </span>
                      ) : null}
                    </>
                  }
                  aside={
                    status.problem === "failing" ? (
                      <span
                        className="shrink-0 whitespace-nowrap rounded-full border border-red-line bg-red-tint px-2 py-0.5 text-caption text-red"
                        title={failureSummary ?? undefined}
                      >
                        {t("agent.reminderCheckFailing")}
                      </span>
                    ) : undefined
                  }
                />
              );
            })}
          </Group>
        )}
      </Section>
    </>
  );
});

/**
 * A task or reminder. The agent owns them; the owner's one action (close, cancel) stays out of the
 * way until the row is hovered or focused, and asks once in place, since it cannot be undone.
 */
/** The line icon: a short arrow off to the side, for work done beside the conversation. */
function LineIcon() {
  return (
    <svg aria-hidden width="12" height="12" viewBox="0 0 12 12" fill="none" className="shrink-0">
      <path
        d="M2 2.5v3.5a2 2 0 0 0 2 2h5.5M7.5 6l2 2-2 2"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A piece of work the agent does beside the conversation (docs/spec.md 4.13): what it is, where it
 * came from and where it stands, and what it is on right now. The whole card opens the task's page;
 * work under way also has "stop", asked once in place; work that stopped before finishing has
 * "continue" (docs/spec.md 4.13 "等回复与已暂停").
 */
function LineRow({
  agentId,
  task,
  selected,
  onOpen,
  onDropped,
  onChanged,
}: {
  agentId: string;
  task: Task;
  selected: boolean;
  onOpen: () => void;
  onDropped: () => void;
  /** Continued: the list catches up. */
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const state = task.line ?? "waiting";
  const active = state !== "done" && state !== "stopped";
  const stoppable = active && state !== "error";
  const workStatus = taskStatus(task);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirming) stopButton.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  const step = state === "running" && task.step ? stepLabel(task.step, t) : null;
  const now = step ? [step.label, step.detail].filter(Boolean).join(": ") : null;
  // What it rests on: the answer it asked for, or nothing (it stopped short).
  const waitingFor = state === "waiting" && task.waitingFor ? t("line.waitingFor", { what: task.waitingFor }) : null;
  const pausedHint = state === "paused" && !task.progress ? t("line.pausedHint") : null;
  const below = now ? `▸ ${now}` : (waitingFor ?? task.progress ?? pausedHint);
  const keepGoing = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await api.continueTask(agentId, task.id);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 409)) setFailure(errorText(t, error));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <div
      className={`group relative flex flex-col gap-1 px-4 py-3 transition-colors duration-[120ms] ${selected ? "bg-accent-tint shadow-[inset_2px_0_0_var(--color-accent)]" : confirming ? "bg-bg2" : "hover:bg-bg2"}`}
    >
      <span className="flex min-w-0 items-start gap-2.5">
        <span className="flex h-[1lh] shrink-0 items-center" title={t(workStatus.labelKey)}>
          <StatusDot state={workStatus.dot} />
          <span className="sr-only">{t(workStatus.labelKey)}</span>
        </span>
        {/* The card's own click: stretched over it, under the buttons that sit on top. */}
        <button
          type="button"
          onClick={onOpen}
          aria-current={selected ? "true" : undefined}
          aria-label={t("line.open", { title: task.title })}
          className="min-w-0 flex-1 rounded-small text-left after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
        >
          <span className="line-clamp-2 wrap-anywhere" title={task.title}>
            {task.title}
          </span>
        </button>
        {stoppable && !confirming ? (
          <Button
            ref={stopButton}
            small
            variant="ghost"
            className="relative z-10 -my-1 -mr-2"
            aria-label={t("line.stopLabel", { title: task.title })}
            onClick={() => setConfirming(true)}
          >
            {t("line.stop")}
          </Button>
        ) : !stoppable ? (
          <span aria-hidden className="flex h-[1lh] shrink-0 items-center">
            <ChevronIcon />
          </span>
        ) : null}
      </span>
      <span className="flex min-w-0 items-center gap-2 pl-[18px] text-caption text-ink2">
        <span className="flex min-w-0 flex-1 items-center gap-1">
          {task.from?.platform ? <PlatformIcon platform={task.from.platform} size={12} /> : null}
          {task.from ? (
            <span className="truncate">
              {task.from.platform === "local" ? t("privateChat.title") : (task.from.name ?? t("chat.dm"))}
            </span>
          ) : null}
        </span>
        <span className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 ${lineTagClass(state)}`}>
          {lineLabel(task, t)}
        </span>
      </span>
      {active && state !== "error" && below ? (
        <span
          className={`truncate pl-[18px] text-caption ${waitingFor ? "text-ink2" : "text-ink3"} ${now ? "font-mono" : ""}`}
          title={below}
        >
          {below}
        </span>
      ) : null}
      {state === "paused" && !confirming ? (
        <span className="relative z-10 flex justify-end pt-0.5">
          <Button
            small
            disabled={busy}
            aria-label={t("line.continueLabel", { title: task.title })}
            onClick={() => void keepGoing()}
          >
            {t("line.continue")}
          </Button>
        </span>
      ) : null}
      {state === "done" && task.summary ? (
        <span className="line-clamp-2 pl-[18px] text-caption text-ink3" title={task.summary}>
          {task.summary}
        </span>
      ) : null}
      {state === "error" && task.error ? (
        <span className="line-clamp-2 pl-[18px] text-caption wrap-anywhere text-red">{task.error}</span>
      ) : null}
      {confirming ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: Escape backs out of the question it belongs to
        <span
          className="relative z-10 flex w-full items-center justify-end gap-1.5 pt-1"
          onKeyDown={onEscape(() => {
            if (!busy) setConfirming(false);
          })}
        >
          <span className="sr-only">{t("line.stopAsk")}</span>
          <Button
            small
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setFailure(null);
              try {
                await api.closeTask(agentId, task.id);
                onDropped();
              } catch (error) {
                if (error instanceof ApiError && error.status === 404) onDropped();
                else setFailure(errorText(t, error));
                setConfirming(false);
              } finally {
                setBusy(false);
              }
            }}
          >
            {t("line.stop")}
          </Button>
          <Button small variant="ghost" autoFocus disabled={busy} onClick={() => setConfirming(false)}>
            {t("work.keep")}
          </Button>
        </span>
      ) : null}
      {failure ? <p className="relative z-10 pl-[18px] text-caption text-red">{failure}</p> : null}
    </div>
  );
}

function WorkRow({
  dot,
  dotLabel,
  label,
  detail,
  aside,
  action,
  actionLabel,
  ask,
  confirm,
  danger = false,
  run,
  onDone,
  onOpen,
  openLabel,
  selected = false,
}: {
  dot?: WorkDot;
  dotLabel?: string;
  label: string;
  detail?: ReactNode;
  aside?: ReactNode;
  /** Absent for a row the owner has nothing to do on (finished work). */
  action?: string;
  actionLabel?: string;
  ask?: string;
  confirm?: string;
  danger?: boolean;
  run?: () => Promise<unknown>;
  onDone?: () => void;
  /** The row opens the task's own page: the whole row is its button, under the action. */
  onOpen?: () => void;
  openLabel?: string;
  selected?: boolean;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const actionButton = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirming) actionButton.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  return (
    <GroupRow
      compact
      align="start"
      className={`group relative flex-wrap transition-colors duration-[120ms] ${confirming ? (danger ? "bg-red-tint" : "bg-bg2") : selected ? "bg-accent-tint shadow-[inset_2px_0_0_var(--color-accent)]" : onOpen ? "hover:bg-bg2" : ""}`}
    >
      <span className="flex min-w-0 flex-1 items-start gap-2.5">
        {dot ? (
          <span className="flex h-[1lh] shrink-0 items-center" title={dotLabel}>
            <StatusDot state={dot} />
            {dotLabel ? <span className="sr-only">{dotLabel}</span> : null}
          </span>
        ) : null}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-start gap-2">
            {onOpen ? (
              <button
                type="button"
                onClick={onOpen}
                aria-current={selected ? "true" : undefined}
                aria-label={openLabel}
                className="min-w-0 flex-1 text-left after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
              >
                <span className="line-clamp-2 wrap-anywhere" title={label}>
                  {label}
                </span>
              </button>
            ) : (
              <span className="min-w-0 flex-1 line-clamp-2 wrap-anywhere" title={label}>
                {label}
              </span>
            )}
            {!confirming ? (
              <>
                {aside}
                {/* Over the row's end on hover or focus, so it takes no room from the text otherwise. */}
                {action ? (
                  <span className="pointer-events-none absolute top-2 right-3 z-10 bg-card pl-1 opacity-0 shadow-[-14px_0_10px_-2px_var(--color-card)] transition-opacity duration-[120ms] group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:static [@media(hover:none)]:-my-1 [@media(hover:none)]:opacity-100 [@media(hover:none)]:shadow-none">
                    <Button
                      ref={actionButton}
                      small
                      variant="ghost"
                      aria-label={actionLabel}
                      onClick={() => setConfirming(true)}
                    >
                      {action}
                    </Button>
                  </span>
                ) : null}
              </>
            ) : null}
          </span>
          {detail ? <span className="text-caption text-ink2">{detail}</span> : null}
        </span>
      </span>
      {confirming ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: Escape backs out of the question it belongs to
        <span
          className="relative z-10 flex w-full items-center justify-end gap-1.5"
          onKeyDown={onEscape(() => {
            if (!busy) setConfirming(false);
          })}
        >
          <span className="sr-only">{ask}</span>
          <Button
            small
            variant={danger ? "danger" : "default"}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setFailure(null);
              try {
                await run?.();
                onDone?.();
              } catch (error) {
                // Already gone (the agent got there first): the list catches up.
                if (error instanceof ApiError && error.status === 404) onDone?.();
                else setFailure(errorText(t, error));
                setConfirming(false);
              } finally {
                setBusy(false);
              }
            }}
          >
            {confirm}
          </Button>
          <Button small variant="ghost" autoFocus disabled={busy} onClick={() => setConfirming(false)}>
            {t("work.keep")}
          </Button>
        </span>
      ) : null}
      {failure ? <p className="w-full text-caption text-red">{failure}</p> : null}
    </GroupRow>
  );
}

function RoleEditor({ agent, onSaved }: { agent: AgentView; onSaved: () => void }) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(agent.role);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) setDraft(agent.role);
  }, [agent.role, editing]);

  async function save() {
    setFailure(null);
    try {
      await api.setRole(agent.id, draft);
    } catch (error) {
      // Keep the editor open with the draft, so nothing typed is lost.
      setFailure(errorText(t, error));
      return;
    }
    setEditing(false);
    setSaved(true);
    onSaved();
  }

  return (
    <Section
      title={t("agent.role")}
      action={
        editing ? null : (
          <Button
            variant="ghost"
            small
            onClick={() => {
              setEditing(true);
              setSaved(false);
            }}
          >
            {t("agent.edit")}
          </Button>
        )
      }
    >
      {editing ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          onKeyDown={onEscape(() => setEditing(false))}
        >
          <Textarea autoFocus rows={6} value={draft} onChange={(e) => setDraft(e.target.value)} />
          <div className="flex gap-2">
            <Button type="submit" variant="primary" small>
              {t("agent.save")}
            </Button>
            <Button variant="ghost" small onClick={() => setEditing(false)}>
              {t("agent.cancel")}
            </Button>
          </div>
        </form>
      ) : agent.role.trim() ? (
        <div className="selectable rounded-card border border-line bg-card px-4 py-3 whitespace-pre-wrap wrap-anywhere">
          {agent.role.trim()}
        </div>
      ) : (
        // Empty, the card is the way to write one, as it says.
        <button
          type="button"
          onClick={() => {
            setEditing(true);
            setSaved(false);
          }}
          className="rounded-card border border-line bg-card px-4 py-3 text-left text-ink3 transition-colors duration-[120ms] hover:bg-bg2 focus-visible:outline-2 focus-visible:outline-accent"
        >
          {t("agent.roleEmpty")}
        </button>
      )}
      {failure ? <p className="px-1 text-small text-red">{failure}</p> : null}
      {saved ? <p className="px-1 text-small text-ink2">{t("agent.roleSaved")}</p> : null}
    </Section>
  );
}

/**
 * The SSH host stopped answering. What the page shows is from the last connection; after a
 * remote reboot the host is prepared again here, in place.
 */
function Unreachable({ id, onReady }: { id: string; onReady: () => Promise<void> | void }) {
  const { t } = useI18n();
  const { hosts } = useSshHosts();
  const host = hosts.find((item) => item.id === id);
  const [open, setOpen] = useState(false);
  if (host && open)
    return (
      <SshSetup
        host={host}
        lead={t("ssh.unreachable")}
        disabled={false}
        onCancel={() => setOpen(false)}
        onReady={() => {
          setOpen(false);
          void onReady();
        }}
      />
    );
  return (
    <div role="status" className="flex flex-col gap-3 rounded-control border border-line bg-bg2 p-3">
      <p className="text-small text-ink2">{t("ssh.unreachable")}</p>
      {host ? (
        <Button small className="self-start" onClick={() => setOpen(true)}>
          {t("ssh.reconnect")}
        </Button>
      ) : null}
    </div>
  );
}

/** Remote SSH location row with version badge and one-click remote Mingle update/redeploy. */
function RemoteLocationRow({
  remote,
  localVersion,
  onUpdated,
}: {
  remote: NonNullable<AgentView["remote"]>;
  localVersion: string;
  onUpdated: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  const { hosts, reload } = useSshHosts();
  const host = hosts.find((item) => item.id === remote.id);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remoteVersion = host?.version ?? null;
  const outdated = Boolean(localVersion && remoteVersion && remoteVersion !== localVersion);
  const upToDate = Boolean(localVersion && remoteVersion && remoteVersion === localVersion);

  async function updateRemote() {
    if (!host || updating) return;
    setUpdating(true);
    setError(null);
    try {
      await api.addSshHost(host.host, host.home);
      await onUpdated();
      reload();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setUpdating(false);
    }
  }

  return (
    <div className="flex flex-col">
      <GroupRow className="flex-wrap">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex flex-wrap items-center gap-2">
            <span>{t("ssh.location")}</span>
            <span className="selectable font-mono text-small text-ink2">{remote.host}</span>
            {updating ? (
              <span className="inline-flex items-center gap-1.5 text-caption text-ink2">
                <Spinner size={12} />
                {localVersion ? t("ssh.updatingSync", { version: localVersion }) : t("ssh.updating")}
              </span>
            ) : error ? (
              <span className="text-caption text-red">
                {remoteVersion ? `v${remoteVersion} · ` : ""}
                {t("ssh.updateFailed")}
              </span>
            ) : outdated && remoteVersion ? (
              <span className="inline-flex items-center rounded-full border border-amber-line bg-amber-tint px-2 py-0.5 text-caption font-medium whitespace-nowrap text-amber">
                {`v${remoteVersion} → v${localVersion}`}
              </span>
            ) : upToDate && remoteVersion ? (
              <span className="inline-flex items-center gap-1.5 text-caption text-green">
                <span className="size-1.5 rounded-full bg-green" />
                {`v${remoteVersion} · ${t("ssh.upToDate")}`}
              </span>
            ) : null}
          </span>
          <span className="text-caption text-ink3">
            {host?.home ? `${t("ssh.independent")} · ${host.home}` : t("ssh.independent")}
          </span>
        </span>
        {host ? (
          updating ? (
            <Button small disabled>
              {t("ssh.updating")}
            </Button>
          ) : error ? (
            <Button small variant="primary" onClick={() => void updateRemote()}>
              {t("ssh.updateRetry")}
            </Button>
          ) : outdated ? (
            <Button small variant="primary" onClick={() => void updateRemote()}>
              {t("ssh.update")}
            </Button>
          ) : (
            <Button small onClick={() => void updateRemote()}>
              {t("ssh.redeploy")}
            </Button>
          )
        ) : null}
      </GroupRow>
      {updating ? (
        <div className="border-t border-line bg-bg2 px-4 py-2 text-caption text-ink2">{t("ssh.updatingHint")}</div>
      ) : null}
      {error ? (
        <div role="alert" className="border-t border-line bg-bg2 px-4 py-2 text-caption text-red">
          {error}
        </div>
      ) : null}
    </div>
  );
}

/** Which harness and model drive the agent. A change applies from the next message. */
function Brain({
  agent,
  version,
  onSaved,
}: {
  agent: AgentView;
  version: string;
  onSaved: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  const { value: harnesses } = useCached<Harness[]>(
    `harnesses:${agent.remote?.id ?? "local"}`,
    () => api.harnesses(agent.remote?.id),
    [],
  );
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<string | null>(null);
  async function save(patch: Partial<Pick<AgentView, "harness" | "model" | "effort">>) {
    setState("saving");
    setError(null);
    try {
      await api.updateAgent(agent.id, patch);
      await onSaved();
      setState("saved");
    } catch (e) {
      setError(errorText(t, e));
      setState("idle");
    }
  }

  const current = harnesses?.find((h) => h.id === agent.harness);
  const why = (h: Harness) =>
    h.disabled
      ? `${h.name}${h.version ? ` ${h.version}` : ""}: ${errorText(t, { code: h.disabled.code, next: h.disabled.reason })}`
      : "";
  // Only the harness this agent uses is explained here; others say why on hover.
  const blocker = current?.disabled ? why(current) : null;
  const missingCurrent = harnesses && !current ? agent.harness : null;
  return (
    <Section title={t("create.brain")}>
      <Group>
        {agent.remote ? <RemoteLocationRow remote={agent.remote} localVersion={version} onUpdated={onSaved} /> : null}
        <GroupRow>
          {current ? <HarnessIcon harness={current} size={24} /> : null}
          <span className="min-w-0 flex-1">{t("brain.harness")}</span>
          <Select
            aria-label={t("create.brain")}
            className="!w-[220px]"
            value={agent.harness}
            disabled={!harnesses || state === "saving"}
            onChange={(e) => save({ harness: e.target.value, model: null })}
          >
            {(harnesses ?? []).map((h) => (
              <option key={h.id} value={h.id} disabled={Boolean(h.disabled)} title={why(h) || undefined}>
                {h.disabled ? `${h.name} · ${t("brain.incompatible")}` : h.name}
              </option>
            ))}
            {harnesses && !current ? <option value={agent.harness}>{agent.harness}</option> : null}
          </Select>
        </GroupRow>
        {current && !current.disabled ? (
          <ModelPicker
            inline
            harness={agent.harness}
            value={agent.model ?? ""}
            effort={agent.effort ?? ""}
            disabled={state === "saving"}
            onChange={(id) => save({ model: id || null })}
            onEffort={(level) => save({ effort: level || null })}
          />
        ) : null}
      </Group>
      {missingCurrent ? (
        <p className="px-1 text-small text-red">
          {missingCurrent}: {t("error.harness_unavailable")}
        </p>
      ) : null}
      {blocker ? <p className="px-1 text-small wrap-anywhere text-red">{blocker}</p> : null}
      {error ? <p className="px-1 text-small text-red">{error}</p> : null}
      {state === "saved" ? <p className="px-1 text-small text-ink2">{t("agent.brainSaved")}</p> : null}
    </Section>
  );
}

/** The delete row asks in place: the question replaces the row the click came from. */
function DeleteRow({
  agent,
  confirming,
  onAsk,
  onCancel,
  onDeleted,
}: {
  agent: AgentView;
  confirming: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onDeleted: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(confirming);
  useLayoutEffect(() => {
    if (wasConfirming.current && !confirming) deleteButton.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  const cancel = () => {
    setFailure(null);
    onCancel();
  };
  return (
    <GroupRow className={`flex-wrap transition-colors duration-[120ms] ${confirming ? "bg-red-tint" : ""}`}>
      <span className="flex min-w-0 flex-1 flex-col" aria-live="polite">
        <span className={confirming ? "font-medium" : undefined}>
          {confirming ? t("agent.deleteTitle", { name: agent.name }) : t("agent.delete")}
        </span>
        <span className="text-caption text-ink2">{t("agent.deleteBody")}</span>
      </span>
      {confirming ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: Escape backs out of the question it belongs to
        <span
          className="flex shrink-0 items-center gap-1.5"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) cancel();
          }}
        >
          <Button
            small
            variant="danger"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setFailure(null);
              try {
                await api.remove(agent.id);
              } catch (error) {
                setFailure(errorText(t, error));
                setBusy(false);
                return;
              }
              await onDeleted();
            }}
          >
            {t("agent.deleteYes")}
          </Button>
          <Button small autoFocus disabled={busy} onClick={cancel}>
            {t("agent.cancel")}
          </Button>
        </span>
      ) : (
        <Button ref={deleteButton} small variant="danger" onClick={onAsk}>
          {t("agent.delete")}
        </Button>
      )}
      {failure ? <p className="w-full text-caption text-red">{failure}</p> : null}
    </GroupRow>
  );
}

/**
 * Start the agent over in a new session, for a session that is stuck or muddled. Its history is
 * gone afterwards, so it asks in place first (DESIGN.md: no modal dialogs).
 */
/** The daily memory tidy-up (docs/spec.md 4.5): one switch, on by default. */
function TidyRow({ agent, onChanged }: { agent: AgentView; onChanged: () => unknown }) {
  const { t } = useI18n();
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <GroupRow className="flex-wrap">
      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
        <span className="flex min-w-0 flex-1 flex-col">
          <span>{t("agent.tidyTitle")}</span>
          <span className="text-caption text-ink2">{t("agent.tidyBody", { name: agent.name })}</span>
        </span>
        <input
          type="checkbox"
          className="size-4 shrink-0 accent-[var(--accent-btn)]"
          checked={agent.tidy}
          onChange={async (e) => {
            setFailure(null);
            try {
              await api.setTidy(agent.id, e.target.checked);
            } catch (error) {
              setFailure(errorText(t, error));
            }
            await onChanged();
          }}
        />
      </label>
      {failure ? <p className="w-full text-caption text-red">{failure}</p> : null}
    </GroupRow>
  );
}

/** Where quiet hours start when the owner first turns them on. */
const QUIET_DEFAULT = "23:00-08:00";

/**
 * Quiet hours (docs/spec.md 4.6): one switch; when on, the window's start and end appear in the same
 * row, saved on Return or "Save", as the lines limit is. Off, it takes one line. Plain 24-hour
 * `HH:MM` fields rather than the browser's time picker, which follows the OS locale (AM/PM in a
 * Chinese console) instead of the console's language.
 */
function QuietRow({ agent, window }: { agent: AgentView; window: string | null }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState(window);
  const [draft, setDraft] = useState<{ start: string; end: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => setSaved(window), [window]);
  const [savedStart = "", savedEnd = ""] = (saved ?? QUIET_DEFAULT).split("-");
  const start = draft?.start ?? savedStart;
  const end = draft?.end ?? savedEnd;
  const changed = draft !== null && `${start}-${end}` !== saved;
  const put = async (next: string | null) => {
    setSaving(true);
    setFailure(null);
    try {
      setSaved((await api.setQuietHours(agent.id, next)).quietHours ?? null);
      setDraft(null);
    } catch (error) {
      setFailure(errorText(t, error));
    } finally {
      setSaving(false);
    }
  };
  const save = () => {
    if (changed && !saving && start && end) void put(`${start}-${end}`);
  };
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") setDraft(null);
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      save();
    }
  };
  const id = `quiet-${agent.id}`;
  return (
    <div className="flex min-h-[52px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
      <label htmlFor={id} className="flex min-w-0 flex-1 basis-56 cursor-pointer flex-col">
        <span>{t("agent.quietTitle")}</span>
        <span className="text-caption text-ink2">{t("agent.quietBody", { name: agent.name })}</span>
      </label>
      <span className="flex shrink-0 items-center gap-2">
        {saved !== null ? (
          <>
            {changed ? (
              <Button small disabled={saving} onClick={save}>
                {t("agent.save")}
              </Button>
            ) : null}
            <span className="text-caption text-ink2">{t("agent.quietFrom")}</span>
            <Input
              aria-label={`${t("agent.quietTitle")} ${t("agent.quietFrom")}`}
              inputMode="numeric"
              maxLength={5}
              size={5}
              placeholder="HH:MM"
              required
              disabled={saving}
              value={start}
              className="w-20 min-w-0 text-center tabular-nums"
              onChange={(e) => {
                setDraft({ start: e.target.value, end });
                setFailure(null);
              }}
              onKeyDown={keys}
            />
            <span className="text-caption text-ink2">{t("agent.quietTo")}</span>
            <Input
              aria-label={`${t("agent.quietTitle")} ${t("agent.quietTo")}`}
              inputMode="numeric"
              maxLength={5}
              size={5}
              placeholder="HH:MM"
              required
              disabled={saving}
              value={end}
              className="w-20 min-w-0 text-center tabular-nums"
              onChange={(e) => {
                setDraft({ start, end: e.target.value });
                setFailure(null);
              }}
              onKeyDown={keys}
            />
          </>
        ) : null}
        <input
          id={id}
          type="checkbox"
          className="size-4 shrink-0 accent-[var(--accent-btn)]"
          checked={saved !== null}
          disabled={saving}
          onChange={(e) => void put(e.target.checked ? QUIET_DEFAULT : null)}
        />
      </span>
      {failure ? (
        <p role="alert" className="w-full text-caption text-red">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

/**
 * How many long jobs it works on at once (docs/spec.md 4.13): a number, saved on Return or "Save",
 * as the bot turn limit of a group is.
 */
function MaxLinesRow({ agent, max }: { agent: AgentView; max: number }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState(max);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => setSaved(max), [max]);
  const changed = draft !== null && Number(draft) !== saved;
  // Not a <form>: the settings page keeps forms for what opens in place (a variable, a handoff).
  const save = async () => {
    if (!changed || saving) return;
    setSaving(true);
    setFailure(null);
    try {
      setSaved((await api.setMaxLines(agent.id, Number(draft))).maxLines ?? Number(draft));
      setDraft(null);
    } catch (error) {
      setFailure(errorText(t, error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex min-h-[52px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
      <label htmlFor={`max-lines-${agent.id}`} className="flex min-w-0 flex-1 basis-56 flex-col">
        <span>{t("agent.linesTitle")}</span>
        <span className="text-caption text-ink2">{t("agent.linesBody", { name: agent.name })}</span>
      </label>
      <span className="flex shrink-0 items-center gap-2">
        {changed ? (
          <Button small disabled={saving} onClick={() => void save()}>
            {t("agent.save")}
          </Button>
        ) : null}
        <Input
          id={`max-lines-${agent.id}`}
          type="number"
          min={1}
          max={128}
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
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void save();
            }
          }}
        />
      </span>
      {failure ? (
        <p role="alert" className="w-full text-caption text-red">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

function ResetRow({ agent, busy, disabled }: { agent: AgentView; busy: boolean; disabled: boolean }) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  // When the question closes (cancelled or done), keyboard focus goes back to the button that asked it.
  const resetButton = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(confirming);
  useLayoutEffect(() => {
    if (wasConfirming.current && !confirming) resetButton.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  const cancel = () => setConfirming(false);
  return (
    <GroupRow className={`flex-wrap transition-colors duration-[120ms] ${confirming ? "bg-amber-tint" : ""}`}>
      <span className="flex min-w-0 flex-1 flex-col" aria-live="polite">
        <span className={confirming ? "font-medium" : undefined}>
          {confirming ? t("agent.resetAsk", { name: agent.name }) : t("agent.resetTitle")}
        </span>
        <span className="text-caption text-ink2">
          {busy ? `${t("agent.resetBody")} ${t("agent.resetBusy")}` : t("agent.resetBody")}
        </span>
      </span>
      {confirming ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: Escape backs out of the question it belongs to
        <span
          className="flex shrink-0 items-center gap-1.5"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !pending) cancel();
          }}
        >
          <Button
            small
            disabled={pending}
            onClick={async () => {
              setPending(true);
              setResult(null);
              try {
                await api.resetSession(agent.id);
                setResult({ ok: true, text: t("agent.resetDone", { name: agent.name }) });
                setConfirming(false);
              } catch (error) {
                setResult({ ok: false, text: errorText(t, error) });
              } finally {
                setPending(false);
              }
            }}
          >
            {t("agent.reset")}
          </Button>
          <Button small autoFocus disabled={pending} onClick={cancel}>
            {t("agent.cancel")}
          </Button>
        </span>
      ) : (
        <Button
          ref={resetButton}
          small
          disabled={disabled}
          onClick={() => {
            setResult(null);
            setConfirming(true);
          }}
        >
          {t("agent.reset")}
        </Button>
      )}
      {result ? <p className={`w-full text-caption ${result.ok ? "text-ink2" : "text-red"}`}>{result.text}</p> : null}
    </GroupRow>
  );
}

/**
 * Copy a prompt for a local agent (Claude Code, Codex) to find why this agent misbehaves and, once the
 * owner agrees, file it on GitHub. Where copying fails, the text shows in place to select by hand.
 */
function DiagnosticsRow({ agent }: { agent: AgentView }) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [state, setState] = useState<
    { kind: "copied" } | { kind: "manual"; text: string } | { kind: "error"; text: string } | null
  >(null);
  useEffect(() => {
    if (state?.kind !== "copied") return;
    const timer = setTimeout(() => setState(null), 4000);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <GroupRow className="flex-wrap">
      <span className="flex min-w-0 flex-1 flex-col">
        <span>{t("agent.diagnosticsTitle")}</span>
        <span className="text-caption text-ink2">{t("agent.diagnosticsBody")}</span>
      </span>
      <Button
        small
        disabled={pending}
        onClick={async () => {
          setPending(true);
          try {
            const { text } = await api.diagnosisPrompt(agent.id);
            setState((await copyText(text)) ? { kind: "copied" } : { kind: "manual", text });
          } catch (error) {
            setState({ kind: "error", text: errorText(t, error) });
          } finally {
            setPending(false);
          }
        }}
      >
        {state?.kind === "copied" ? t("agent.diagnosticsCopied") : t("agent.diagnosticsCopy")}
      </Button>
      {state?.kind === "manual" ? (
        <pre className="selectable w-full overflow-x-auto rounded-control bg-bg2 p-3 font-mono text-caption whitespace-pre-wrap wrap-anywhere text-ink2">
          {state.text}
        </pre>
      ) : null}
      {state?.kind === "error" ? <p className="w-full text-caption text-red">{state.text}</p> : null}
    </GroupRow>
  );
}

/** Retry or dismiss a message; disabled while the request runs, so a double click does not send it twice. */
function MessageActions({
  onRetry,
  onIgnore,
  inline = false,
}: {
  onRetry: () => Promise<void>;
  onIgnore: () => Promise<void>;
  inline?: boolean;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {inline ? (
        <>
          <button
            type="button"
            disabled={busy}
            className="min-h-7 px-1 font-medium text-accent hover:underline disabled:opacity-45"
            onClick={() => run(onRetry)}
          >
            {t("agent.retry")}
          </button>
          <button
            type="button"
            disabled={busy}
            className="min-h-7 px-1 font-medium text-ink2 hover:underline disabled:opacity-45"
            onClick={() => run(onIgnore)}
          >
            {t("agent.ignore")}
          </button>
        </>
      ) : (
        <>
          <Button small disabled={busy} onClick={() => run(onRetry)}>
            {t("agent.retry")}
          </Button>
          <Button small variant="ghost" disabled={busy} onClick={() => run(onIgnore)}>
            {t("agent.ignore")}
          </Button>
        </>
      )}
    </span>
  );
}

/** A conversation row in the activity: a chat, or a channel with the threads under it. */
interface ConversationNode {
  key: string;
  platform: Activity["platform"];
  /** The chat itself; absent for a channel only its threads spoke in. */
  own?: Conversation;
  head: Conversation["chat"];
  threads: Conversation[];
  latestAt: number;
}

/** Threads go under their channel; the rows are newest first (DESIGN.md "Agent · 动态"). */
function conversationTree(conversations: Conversation[]): ConversationNode[] {
  const nodes = new Map<string, ConversationNode>();
  for (const c of conversations.filter((c) => !c.parent)) {
    nodes.set(c.chat.id, {
      key: c.chat.id,
      platform: c.platform,
      own: c,
      head: c.chat,
      threads: [],
      latestAt: c.latestAt,
    });
  }
  for (const c of conversations.filter((c) => c.parent)) {
    const parent = c.parent as NonNullable<Conversation["parent"]>;
    const node = nodes.get(parent.id) ?? {
      key: parent.id,
      platform: c.platform,
      head: parent,
      threads: [],
      latestAt: 0,
    };
    node.threads.push(c);
    node.latestAt = Math.max(node.latestAt, c.latestAt);
    nodes.set(parent.id, node);
  }
  for (const node of nodes.values()) node.threads.sort((a, b) => b.latestAt - a.latestAt);
  return [...nodes.values()].sort((a, b) => b.latestAt - a.latestAt);
}

/** How many of these messages still need the owner, by what they need. */
function needs(messages: Activity[]): { failed: number; unanswered: number; held: number } {
  const inbound = messages.filter((m) => m.direction === "in");
  return {
    failed: inbound.filter((m) => m.state === "failed").length,
    unanswered: inbound.filter((m) => m.state === "unanswered").length,
    held: inbound.filter((m) => m.state === "held").length,
  };
}

const ActivityList = memo(function ActivityList({
  agent,
  conversations,
  handoffs,
  onRetry,
  onIgnore,
  onOpenChat,
  onOpenGroup,
  onOpenTask,
  reveal,
}: {
  agent: AgentView;
  conversations: Conversation[];
  handoffs: HandoffView[];
  onRetry: (ids: string[]) => Promise<void>;
  onIgnore: (ids: string[]) => Promise<void>;
  /** The private chat is read where it is written: its row opens it. */
  onOpenChat: () => void;
  /** A group's settings live in the agent's settings; its row links there. */
  onOpenGroup: (chatId: string) => void;
  /** The work a message started or was handed to: its line under the message opens the task. */
  onOpenTask: (taskId: string) => void;
  /** Back from a task: open the conversation at the message it was started from. */
  reveal: { chatId: string; messageId: string } | null;
}) {
  const nodes = useMemo(() => conversationTree(conversations), [conversations]);
  // The newest conversation opens by itself: what just happened reads at once, as the timeline did.
  // Not the private chat: it opens on its own tab.
  const newest = useMemo(() => nodes.find((n) => n.platform !== "local"), [nodes]);
  const [open, setOpen] = useState<Set<string>>(() => new Set(newest ? [newest.key] : []));
  const seeded = useRef(Boolean(newest));
  useEffect(() => {
    if (seeded.current || !newest) return;
    seeded.current = true;
    setOpen(new Set([newest.key]));
  }, [newest]);
  const toggle = useCallback(
    (key: string) =>
      setOpen((current) => {
        const next = new Set(current);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      }),
    [],
  );
  // Back from a task: its conversation (and thread) opens, and the message it started from shows, marked.
  const revealed = useRef<typeof reveal>(null);
  useEffect(() => {
    if (!reveal || revealed.current === reveal) return;
    const node = nodes.find((n) => n.key === reveal.chatId || n.threads.some((th) => th.chat.id === reveal.chatId));
    if (!node) return;
    revealed.current = reveal;
    setOpen((current) => new Set([...current, node.key, reveal.chatId]));
    requestAnimationFrame(() => {
      const message = document.querySelector<HTMLElement>(`[data-message="${CSS.escape(reveal.messageId)}"]`);
      const row = document.querySelector<HTMLElement>(`[data-conversation="${CSS.escape(node.key)}"]`);
      (message ?? row)?.scrollIntoView({ block: "center" });
      row?.focus({ preventScroll: true });
      if (!message) return;
      message.classList.add("revealed");
      setTimeout(() => message.classList.remove("revealed"), 1800);
    });
  }, [reveal, nodes]);
  // Handoffs go in among the conversations by time, no further back than the conversations shown reach.
  const rows = useMemo(() => {
    const oldest = conversations.length >= 20 ? Math.min(...conversations.map((c) => c.latestAt)) : 0;
    const items: (
      | { kind: "chat"; at: number; node: ConversationNode }
      | { kind: "handoff"; at: number; h: HandoffView }
    )[] = [
      ...nodes.map((node) => ({ kind: "chat" as const, at: node.latestAt, node })),
      ...handoffs.filter((h) => h.createdAt >= oldest).map((h) => ({ kind: "handoff" as const, at: h.createdAt, h })),
    ];
    return items.sort((a, b) => b.at - a.at);
  }, [conversations, handoffs, nodes]);
  // Like a Mac list: ↑↓ move between rows, → opens, ← closes.
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-conversation]");
    if (!row || event.nativeEvent.isComposing) return;
    const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-conversation]")];
    const i = all.indexOf(row);
    const key = row.dataset.conversation as string;
    if (event.key === "ArrowDown") all[i + 1]?.focus();
    else if (event.key === "ArrowUp") all[i - 1]?.focus();
    else if (event.key === "ArrowRight" && !open.has(key)) toggle(key);
    else if (event.key === "ArrowLeft" && open.has(key)) toggle(key);
    else return;
    event.preventDefault();
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the row buttons inside
    <div onKeyDown={onKeyDown}>
      <Group>
        {rows.map((row) =>
          row.kind === "handoff" ? (
            <HandoffItem key={row.h.id} handoff={row.h} agent={agent} />
          ) : (
            <ConversationRow
              key={row.node.key}
              agent={agent}
              node={row.node}
              expanded={open.has(row.node.key)}
              openThreads={
                row.node.threads.length
                  ? row.node.threads
                      .filter((th) => open.has(th.chat.id))
                      .map((th) => th.chat.id)
                      .join("\0")
                  : ""
              }
              onToggle={row.node.platform === "local" ? onOpenChat : toggle}
              onOpenGroup={onOpenGroup}
              onOpenTask={onOpenTask}
              onRetry={onRetry}
              onIgnore={onIgnore}
            />
          ),
        )}
      </Group>
    </div>
  );
});

const ConversationRow = memo(function ConversationRow({
  agent,
  node,
  expanded,
  openThreads,
  onToggle,
  onOpenGroup,
  onOpenTask,
  onRetry,
  onIgnore,
}: {
  agent: AgentView;
  node: ConversationNode;
  expanded: boolean;
  /** Null-delimited ids of expanded child threads; scalar prop keeps memo hits when another row toggles. */
  openThreads: string;
  onToggle: (key: string) => void;
  onOpenGroup: (chatId: string) => void;
  onOpenTask: (taskId: string) => void;
  onRetry: (ids: string[]) => Promise<void>;
  onIgnore: (ids: string[]) => Promise<void>;
}) {
  const { t } = useI18n();
  const openThreadSet = useMemo(() => (openThreads ? new Set(openThreads.split("\0")) : null), [openThreads]);
  const all = useMemo(
    () => [...(node.own?.messages ?? []), ...node.threads.flatMap((c) => c.messages)],
    [node.own, node.threads],
  );
  const kind = node.head.kind;
  const title =
    node.platform === "local"
      ? t("privateChat.title")
      : kind === "dm"
        ? (node.own &&
            personLabel(
              t,
              node.own.messages.find((m) => m.direction === "in"),
            )) ||
          node.head.name ||
          t("chat.dm")
        : node.head.name || t(kind === "thread" ? "chat.thread" : "chat.group");
  const where = [
    t(kind === "dm" ? "chat.dm" : kind === "thread" ? "chat.thread" : "chat.group"),
    ...(node.threads.length ? [t("activity.threads", { count: String(node.threads.length) })] : []),
  ].join(" · ");
  const preview = node.own?.messages.length ? node.own.messages : (node.threads[0]?.messages ?? []);
  // A group with settings: a way to them from its row. The settings themselves are not shown here.
  const settable = kind === "group" && node.own !== undefined && node.own.listen !== null;
  return (
    <div>
      <div className="group/head relative">
        <ConversationHead
          id={node.key}
          icon={<PlatformIcon platform={node.platform} size={20} />}
          title={title}
          where={where}
          messages={all}
          latestAt={node.latestAt}
          expanded={expanded}
          preview={preview}
          dm={kind === "dm"}
          trailing={settable}
          onToggle={onToggle}
        />
        {settable ? (
          <button
            type="button"
            aria-label={t("groups.settingsOf", { name: title })}
            title={t("groups.settings")}
            onClick={() => onOpenGroup(node.key)}
            className="absolute top-[7px] right-2 grid size-7 place-items-center rounded-control text-ink3 transition-colors duration-[120ms] hover:bg-sel hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
          >
            <SettingsIcon />
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div className="rise">
          {node.own ? (
            <ConversationMessages
              agent={agent}
              conversation={node.own}
              onOpenTask={onOpenTask}
              onRetry={onRetry}
              onIgnore={onIgnore}
            />
          ) : null}
          {node.threads.map((thread) => {
            const threadOpen = openThreadSet?.has(thread.chat.id) ?? false;
            return (
              <div key={thread.chat.id} className="ml-12 border-t border-line">
                <ConversationHead
                  id={thread.chat.id}
                  thread
                  icon={
                    <span className="flex size-5 shrink-0 items-center justify-center rounded-small border border-line2 text-ink3">
                      <ThreadIcon />
                    </span>
                  }
                  title={thread.chat.name || t("chat.thread")}
                  where={t("chat.thread")}
                  messages={thread.messages}
                  latestAt={thread.latestAt}
                  expanded={threadOpen}
                  preview={thread.messages}
                  onToggle={onToggle}
                />
                {threadOpen ? (
                  <div className="rise">
                    <ConversationMessages
                      agent={agent}
                      conversation={thread}
                      thread
                      onOpenTask={onOpenTask}
                      onRetry={onRetry}
                      onIgnore={onIgnore}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});

/** A conversation's row: where, what still needs the owner, when, and, closed, the last exchange. */
function ConversationHead({
  id,
  icon,
  title,
  where,
  messages,
  latestAt,
  expanded,
  preview,
  thread = false,
  dm = false,
  trailing = false,
  onToggle,
}: {
  id: string;
  icon: ReactNode;
  title: string;
  where: string;
  messages: Activity[];
  latestAt: number;
  expanded: boolean;
  preview: Activity[];
  thread?: boolean;
  dm?: boolean;
  /** Leaves room on the right for a button that sits over the row. */
  trailing?: boolean;
  onToggle: (key: string) => void;
}) {
  const { t, locale } = useI18n();
  const need = needs(messages);
  // The last thing said and, when the agent answered it, the answer under it.
  const last = preview.at(-1);
  const asked = [...preview].reverse().find((m) => m.direction === "in");
  const exchange = last ? (last.direction === "out" && asked ? [asked, last] : [last]) : [];
  return (
    <button
      type="button"
      data-conversation={id}
      aria-expanded={expanded}
      onClick={() => onToggle(id)}
      className={`flex w-full gap-3 py-3 text-left hover:bg-bg3 group-hover/head:bg-bg3 ${trailing ? "pr-11" : "pr-4"} ${thread ? "" : "pl-4"}`}
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2 text-small">
          <span className="min-w-0 max-w-[60%] shrink truncate font-semibold" title={title}>
            {title}
          </span>
          {/* Narrow rows keep the name and what needs the owner; the kind of chat is the first to go. */}
          <span className="hidden min-w-0 flex-1 truncate text-ink3 min-[640px]:block">{where}</span>
          <span className="flex-1 min-[640px]:hidden" />
          {need.failed ? (
            <span className="shrink-0 whitespace-nowrap rounded-small border border-red-line bg-red-tint px-1.5 text-caption text-red">
              {t("activity.failedCount", { count: String(need.failed) })}
            </span>
          ) : null}
          {need.unanswered ? (
            <span className="shrink-0 whitespace-nowrap rounded-small border border-amber-line bg-amber-tint px-1.5 text-caption text-amber">
              {t("activity.unansweredCount", { count: String(need.unanswered) })}
            </span>
          ) : null}
          {need.held ? (
            <span className="shrink-0 whitespace-nowrap rounded-small border border-amber-line bg-amber-tint px-1.5 text-caption text-amber">
              {t("agent.held")}
            </span>
          ) : null}
          <span className="shrink-0 whitespace-nowrap text-caption text-ink3">{relativeTime(latestAt, locale)}</span>
        </span>
        {expanded
          ? null
          : exchange.map((m, i) => (
              <span key={m.id} className="flex min-w-0 gap-1 text-small text-ink2">
                {i ? (
                  <svg
                    aria-hidden
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                    className="mt-0.5 shrink-0 text-ink3"
                  >
                    <path
                      d="M3 1.5v4A2.5 2.5 0 0 0 5.5 8H10"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                    />
                  </svg>
                ) : null}
                {/* In a direct chat the row already names the person: only the agent's turn is labelled. */}
                {dm && m.direction === "in" ? null : (
                  <span className={`shrink-0 ${m.direction === "in" ? "text-ink" : ""}`}>
                    {t("activity.said", { name: m.direction === "out" ? (m.sender ?? "") : personLabel(t, m) })}
                  </span>
                )}
                <span className="min-w-0 truncate">{m.body.replace(/\s+/g, " ") || m.files.join(", ")}</span>
              </span>
            ))}
      </span>
      <DisclosureIcon
        className={`mt-1 text-ink3 transition-transform duration-[180ms] ${expanded ? "" : "-rotate-90"}`}
      />
    </button>
  );
}

/** Who said it: their name, "you" when it cannot mean two people, or a stable label. */
/** An open conversation, read top-down as it was said; earlier messages on request. */
function ConversationMessages({
  agent,
  conversation,
  thread = false,
  onOpenTask,
  onRetry,
  onIgnore,
}: {
  agent: AgentView;
  conversation: Conversation;
  thread?: boolean;
  onOpenTask: (taskId: string) => void;
  onRetry: (ids: string[]) => Promise<void>;
  onIgnore: (ids: string[]) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [older, setOlder] = useState<{ messages: Activity[]; earlier: number; cursor: number | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  // What the last poll says wins: a message read earlier may have been retried or ignored since.
  const fresh = new Map(conversation.messages.map((m) => [m.id, m]));
  const messages = [...(older?.messages.filter((m) => !fresh.has(m.id)) ?? []), ...conversation.messages].sort(
    (a, b) => a.createdAt - b.createdAt,
  );
  const earlier = older ? older.earlier : conversation.earlier;
  const cursor = older ? older.cursor : conversation.cursor;
  const loadEarlier = async () => {
    if (cursor === null) return;
    setLoading(true);
    try {
      const [page] = await api.conversations(agent.id, { chat: conversation.chat.id, before: cursor });
      setOlder((current) => ({
        messages: [...(page?.messages ?? []), ...(current?.messages ?? [])],
        earlier: page?.earlier ?? 0,
        cursor: page?.cursor ?? null,
      }));
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className={`flex flex-col pr-4 pb-3 ${thread ? "pl-8" : "pl-12"}`}>
      {earlier > 0 && cursor !== null ? (
        <button
          type="button"
          disabled={loading}
          onClick={() => void loadEarlier()}
          className={`mb-1 min-h-7 self-start text-caption font-medium hover:underline disabled:opacity-45 ${failed ? "text-red" : "text-accent"}`}
        >
          {failed ? t("activity.earlierFailed") : t("activity.earlier", { count: String(earlier) })}
        </button>
      ) : null}
      {messages.map((m) => (
        <div
          key={m.id}
          data-message={m.id}
          className={`flex flex-col gap-0.5 ${m.direction === "out" ? "my-1 ml-4 border-l-2 border-line2 py-0.5 pl-3" : "py-1.5"}`}
        >
          <div className="flex min-w-0 items-baseline gap-2 text-small">
            <span className="min-w-0 max-w-[60%] truncate font-semibold">
              {m.direction === "out" ? m.sender : personLabel(t, m)}
            </span>
            <span className="shrink-0 whitespace-nowrap text-caption text-ink3">
              {relativeTime(m.createdAt, locale)}
            </span>
          </div>
          <p className="selectable line-clamp-4 whitespace-pre-wrap wrap-anywhere">{m.body}</p>
          {m.line && (m.line.started || m.direction === "in") ? (
            <button
              type="button"
              onClick={() => m.line && onOpenTask(m.line.id)}
              className="flex min-h-6 min-w-0 items-center gap-1.5 self-start rounded-small text-left text-caption text-ink3 hover:text-ink2 hover:underline focus-visible:outline-2 focus-visible:outline-accent"
            >
              <LineIcon />
              <span className="truncate">
                {t(m.line.started ? "line.started" : "line.handed", { title: m.line.title })}
                {" · "}
                {m.line.state === "running" ? t("line.now") : t(`line.${m.line.state}` as MessageKey)}
              </span>
              <span aria-hidden>›</span>
            </button>
          ) : null}
          {m.files.length ? (
            <p className="truncate font-mono text-caption text-ink2" title={m.files.join(", ")}>
              {m.files.join(", ")}
            </p>
          ) : null}
          {m.direction === "in" && m.state === "unanswered" ? (
            <p className="flex flex-wrap items-center gap-1.5 text-caption text-amber">
              <StatusDot state="awaiting_approval" />
              {t("agent.unanswered")}
              <MessageActions inline onRetry={() => onRetry([m.id])} onIgnore={() => onIgnore([m.id])} />
            </p>
          ) : null}
          {m.direction === "in" && m.state === "waiting" ? (
            <p className="flex flex-wrap items-center gap-1.5 text-caption text-ink2">
              <StatusDot state="reconnecting" />
              {m.retryAt ? t("agent.waitingUntil", { time: shortDateTime(m.retryAt, locale) }) : t("agent.waiting")}
              <MessageActions inline onRetry={() => onRetry([m.id])} onIgnore={() => onIgnore([m.id])} />
            </p>
          ) : null}
          {m.direction === "in" && m.state === "failed" ? (
            <p className="flex flex-wrap items-center gap-1.5 text-caption text-red">
              <StatusDot state="error" />
              {t("agent.failed")}
              <MessageActions inline onRetry={() => onRetry([m.id])} onIgnore={() => onIgnore([m.id])} />
            </p>
          ) : null}
          {m.direction === "in" && m.state === "held" ? (
            <p className="flex items-center gap-1.5 text-caption text-amber">
              <StatusDot state="awaiting_approval" />
              {t("agent.held")}
            </p>
          ) : null}
          {m.direction === "in" && m.triggers && m.state === "ignored" ? (
            <p className="text-caption text-ink3">{t("agent.ignored")}</p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

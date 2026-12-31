import { type ReactNode, useCallback, useState } from "react";
import { type Activity, ApiError, api, type TaskDetail } from "./api.ts";
import { errorText, useI18n } from "./i18n.ts";
import { PlatformIcon } from "./platforms.tsx";
import { usePolling } from "./poll.ts";
import { onEscape } from "./shortcuts.ts";
import { BackIcon, Button, clockTime, Input, relativeTime, Section, StatusDot, shortDateTime, Waiting } from "./ui.tsx";
import { lineLabel, lineTagClass, personLabel, stepLabel, taskStatus } from "./work.ts";

/**
 * One task in full (docs/spec.md 4.13 "任务详情", DESIGN.md "同时做几件事"): why it was started and
 * what was asked, the steps its line took, what it said and was told, and how it ended. Opened in
 * place of the activity, never in a dialog; "back" returns to it.
 */
export function TaskPage({
  agentId,
  taskId,
  onBack,
  onShowMessage,
  onChanged,
}: {
  agentId: string;
  taskId: string;
  onBack: () => void;
  /** Back to the activity, opened at the message the task was started from. */
  onShowMessage: (chatId: string, messageId: string) => void;
  /** The task changed here (stopped, retried, told): the task list catches up. */
  onChanged: () => void;
}) {
  const { t, locale } = useI18n();
  const [task, setTask] = useState<TaskDetail | null>(null);
  const [problem, setProblem] = useState<"failed" | "gone" | null>(null);
  const refresh = useCallback(async () => {
    try {
      const next = await api.task(agentId, taskId);
      setTask(next);
      setProblem(null);
    } catch (error) {
      setProblem(error instanceof ApiError && error.status === 404 ? "gone" : "failed");
    }
  }, [agentId, taskId]);
  // Briskly while it works, so the steps read as they happen; ETag 304 keeps quiet ticks free.
  const working = task?.line === "running" || task?.line === "queued";
  usePolling(refresh, working ? 2000 : 6000);
  const back = (
    <Button variant="ghost" small onClick={onBack}>
      <BackIcon />
      {t("taskPage.back")}
    </Button>
  );
  if (!task) {
    return (
      <>
        <nav className="-mb-3 -ml-2.5">{back}</nav>
        {problem === "gone" ? (
          <p className="text-small text-ink2">{t("taskPage.gone")}</p>
        ) : problem === "failed" ? (
          <div className="flex flex-wrap items-center gap-3 rounded-card border border-red-line bg-red-tint px-4 py-3">
            <span className="min-w-0 flex-1 text-small text-red">{t("taskPage.failed")}</span>
            <Button small onClick={() => void refresh()}>
              {t("agent.retry")}
            </Button>
          </div>
        ) : (
          <Waiting>{t("taskPage.loading")}</Waiting>
        )}
      </>
    );
  }

  const state = task.line;
  const status = taskStatus(task);
  const active = state === "running" || state === "queued" || state === "waiting" || state === "paused";
  const from = task.from;
  // Why it rests (docs/spec.md 4.13 "等回复与已暂停"): the answer it asked for, or it stopped short.
  const rests =
    state === "waiting" && task.waitingFor
      ? t("line.waitingFor", { what: task.waitingFor })
      : state === "paused"
        ? t("line.pausedHint")
        : null;
  return (
    <>
      <nav className="-mb-3 -ml-2.5 flex flex-wrap items-center justify-between gap-2">
        {back}
        <TaskActions agentId={agentId} task={task} onChanged={onChanged} onRefresh={refresh} onGone={onBack} />
      </nav>
      {problem === "failed" ? <p className="-mb-4 text-caption text-red">{t("taskPage.failed")}</p> : null}

      <header className="flex flex-col gap-2.5">
        <h1 className="selectable text-title2 font-semibold wrap-anywhere">{task.title}</h1>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 text-small">
          <span
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-caption ${state ? lineTagClass(state) : "bg-bg3 text-ink2"}`}
          >
            <StatusDot state={status.dot} />
            {state ? lineLabel(task, t) : t(`task.${task.status}` as "task.todo")}
          </span>
          {from ? (
            <span className="flex min-w-0 items-center gap-1.5 text-ink2">
              <span aria-hidden className="text-ink3">
                ·
              </span>
              {from.platform ? <PlatformIcon platform={from.platform} size={14} /> : null}
              <span className="truncate">
                {from.platform === "local" ? t("privateChat.title") : (from.name ?? t("chat.dm"))}
              </span>
            </span>
          ) : null}
        </div>
        {rests ? <p className="selectable text-small wrap-anywhere text-ink2">{rests}</p> : null}
      </header>

      {task.source || task.brief ? (
        <Section
          title={t("taskPage.why")}
          action={
            <span className="text-caption text-ink3">
              {t("taskPage.startedAt", { time: shortDateTime(task.createdAt, locale) })}
            </span>
          }
        >
          <div className="flex flex-col gap-3 rounded-card border border-line bg-bg2 p-3">
            {task.source ? <SourceCard message={task.source} onShow={onShowMessage} /> : null}
            {task.brief ? (
              <div className="flex flex-col gap-1 px-1">
                <span className="text-caption text-ink3">{t("taskPage.brief")}</span>
                <p className="selectable whitespace-pre-wrap wrap-anywhere text-small text-ink2">{task.brief}</p>
              </div>
            ) : null}
          </div>
        </Section>
      ) : null}

      {state ? (
        <Steps task={task} />
      ) : (
        <p className="rounded-card border border-line bg-bg2 px-4 py-3 text-small text-ink2">{t("taskPage.note")}</p>
      )}

      {state ? (
        <Section title={t("taskPage.talk")}>
          {state === "done" && task.summary ? (
            <Callout tone="done" label={t("taskPage.summary")}>
              {task.summary}
            </Callout>
          ) : null}
          {state === "error" && task.error ? (
            <Callout tone="error" label={t("taskPage.error")}>
              {task.error}
            </Callout>
          ) : null}
          {/* Finished work with nothing said shows its result alone, not an empty box under it. */}
          {active || task.messages.length || task.tells.length || !(task.summary || task.error) ? (
            <div className="overflow-hidden rounded-card border border-line bg-card">
              <Talk task={task} />
              {active ? (
                <Tell
                  agentId={agentId}
                  taskId={task.id}
                  onSent={() => {
                    void refresh();
                    onChanged();
                  }}
                />
              ) : null}
            </div>
          ) : null}
        </Section>
      ) : null}
    </>
  );
}

/** Stop work under way, or try again / close work that stopped with an error; asked once, in place. */
function TaskActions({
  agentId,
  task,
  onChanged,
  onRefresh,
  onGone,
}: {
  agentId: string;
  task: TaskDetail;
  onChanged: () => void;
  onRefresh: () => Promise<void>;
  onGone: () => void;
}) {
  const { t } = useI18n();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const state = task.line;
  const stoppable = state === "running" || state === "queued" || state === "waiting" || state === "paused";
  // A plain task the owner can close; finished or stopped work has nothing left to do.
  const closable = state === "error" || (!state && task.status !== "done" && task.status !== "closed");
  if (!stoppable && !closable) return null;
  const run = async (action: () => Promise<unknown>, after: () => void) => {
    setBusy(true);
    setFailure(null);
    try {
      await action();
      after();
      onChanged();
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) onGone();
      else setFailure(errorText(t, error));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };
  const close = () => run(() => api.closeTask(agentId, task.id), onGone);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape backs out of the question it belongs to
    <span
      className="flex flex-wrap items-center justify-end gap-1.5"
      onKeyDown={onEscape(() => {
        if (!busy) setAsking(false);
      })}
    >
      {asking ? (
        <>
          <span className="sr-only">{stoppable ? t("line.stopAsk") : t("taskPage.closeAsk")}</span>
          <Button small variant={stoppable ? "danger" : "default"} disabled={busy} onClick={() => void close()}>
            {stoppable ? t("taskPage.stopYes") : t("taskPage.closeYes")}
          </Button>
          <Button small variant="ghost" autoFocus disabled={busy} onClick={() => setAsking(false)}>
            {t("taskPage.cancel")}
          </Button>
        </>
      ) : stoppable ? (
        <>
          {state === "paused" ? (
            <Button
              small
              disabled={busy}
              onClick={() =>
                void run(
                  () => api.continueTask(agentId, task.id),
                  () => void onRefresh(),
                )
              }
            >
              {t("line.continue")}
            </Button>
          ) : null}
          <Button small variant="danger" onClick={() => setAsking(true)}>
            {t("taskPage.stop")}
          </Button>
        </>
      ) : (
        <>
          {state === "error" ? (
            <Button
              small
              disabled={busy}
              onClick={() =>
                void run(
                  () => api.retryTask(agentId, task.id),
                  () => void onRefresh(),
                )
              }
            >
              {t("taskPage.retry")}
            </Button>
          ) : null}
          <Button small disabled={busy} onClick={() => setAsking(true)}>
            {t("taskPage.close")}
          </Button>
        </>
      )}
      {failure ? <span className="w-full text-right text-caption text-red">{failure}</span> : null}
    </span>
  );
}

/** The message the task was started from, with a way back to it in the activity. */
function SourceCard({ message, onShow }: { message: Activity; onShow: (chatId: string, messageId: string) => void }) {
  const { t, locale } = useI18n();
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-1.5 rounded-control border border-line bg-card px-3.5 py-3">
      <div className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2 text-small">
          <span className="min-w-0 truncate font-semibold">{personLabel(t, message)}</span>
          <span className="shrink-0 whitespace-nowrap text-caption text-ink3">
            {relativeTime(message.createdAt, locale)}
          </span>
        </span>
        <p className="selectable line-clamp-4 whitespace-pre-wrap wrap-anywhere text-small">{message.body}</p>
      </div>
      <button
        type="button"
        onClick={() => onShow(message.chat.id, message.id)}
        className="min-h-7 shrink-0 rounded-small px-1 text-caption font-medium whitespace-nowrap text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent"
      >
        {t("taskPage.showInActivity")} ›
      </button>
    </div>
  );
}

/** The steps the task's line took, oldest first, and what it does this moment. */
function Steps({ task }: { task: TaskDetail }) {
  const { t, locale } = useI18n();
  const running = task.line === "running";
  const live = running ? task.live : null;
  const count = String(task.actions.length);
  // Only the latest are kept: say so once the list is full.
  const caption =
    task.actions.length >= 30
      ? t("taskPage.stepsLatest", { count })
      : running
        ? t("taskPage.stepCountLive", { count })
        : t("taskPage.stepCount", { count });
  return (
    <Section
      title={t("taskPage.steps")}
      action={task.actions.length || live ? <span className="text-caption text-ink3">{caption}</span> : undefined}
    >
      {task.actions.length === 0 && !live ? (
        <p className="rounded-card border border-line bg-card px-4 py-3 text-small text-ink2">
          {running || task.line === "queued" ? t("taskPage.noSteps") : t("taskPage.noStepsDone")}
        </p>
      ) : (
        <ol className="flex flex-col rounded-card border border-line bg-card py-1.5">
          {task.actions.map((step) => {
            const { label, detail } = stepLabel(step, t);
            return (
              <StepRow
                // Steps only ever append and the oldest drop off; two at the same millisecond are the same step.
                key={`${step.at}-${step.tool}-${step.detail}`}
                time={clockTime(step.at, locale)}
                label={label}
                detail={detail}
              />
            );
          })}
          {live ? (
            <StepRow
              time={clockTime(live.at, locale)}
              label={live.kind === "tool" ? t("taskPage.working") : t("taskPage.thinking")}
              detail={live.kind === "tool" && live.tool ? stepLabel({ tool: live.tool, detail: "" }, t).label : ""}
              now
            />
          ) : null}
        </ol>
      )}
    </Section>
  );
}

function StepRow({ time, label, detail, now = false }: { time: string; label: string; detail: string; now?: boolean }) {
  const { t } = useI18n();
  return (
    <li className="flex min-h-9 min-w-0 items-center gap-3 px-4 py-1">
      <span className="w-11 shrink-0 font-mono text-caption text-ink3 tabular-nums">{time}</span>
      <span aria-hidden className="flex w-2 shrink-0 justify-center">
        <span className={`size-1.5 rounded-full ${now ? "breathe size-2 bg-accent" : "bg-ink3"}`} />
      </span>
      <span
        className={`shrink-0 whitespace-nowrap rounded-small border px-1.5 py-px text-caption ${now ? "border-transparent bg-accent-tint text-accent" : "border-line bg-bg2 text-ink2"}`}
      >
        {now ? <span className="sr-only">{t("taskPage.now")} </span> : null}
        {label}
      </span>
      <span className="selectable min-w-0 flex-1 truncate text-small" title={detail || undefined}>
        {detail}
      </span>
    </li>
  );
}

/** A result or a failure, in full: no two-line cut here. */
function Callout({ tone, label, children }: { tone: "done" | "error"; label: string; children: ReactNode }) {
  return (
    <div
      className={`flex flex-col gap-1 rounded-card border px-4 py-3 ${tone === "error" ? "border-red-line bg-red-tint" : "border-line bg-bg2"}`}
    >
      <span className={`text-caption font-medium ${tone === "error" ? "text-red" : "text-green"}`}>{label}</span>
      <p className="selectable whitespace-pre-wrap wrap-anywhere text-small">{children}</p>
    </div>
  );
}

/** What was said about the task, in order: its line's messages, what was handed to it, the owner's notes. */
function Talk({ task }: { task: TaskDetail }) {
  const { t, locale } = useI18n();
  const items = [
    ...task.messages.map((m) => ({
      key: m.id,
      at: m.createdAt,
      who: m.direction === "out" ? (m.sender ?? "") : personLabel(t, m),
      where: m.chat.kind === "thread" ? t("taskPage.inThread") : null,
      body: m.body,
      out: m.direction === "out",
    })),
    ...task.tells.map((tell) => ({
      key: `tell-${tell.at}-${tell.text}`,
      at: tell.at,
      who: t("taskPage.you"),
      where: t("taskPage.fromConsole"),
      body: tell.text,
      out: false,
    })),
  ].sort((a, b) => a.at - b.at);
  if (!items.length) return <p className="px-4 py-3 text-small text-ink2">{t("taskPage.noTalk")}</p>;
  return (
    <div className="flex flex-col divide-y divide-line">
      {items.map((item) => (
        <div key={item.key} className="flex flex-col gap-0.5 px-4 py-3">
          <span className="flex min-w-0 items-baseline gap-2 text-small">
            <span className="min-w-0 max-w-[60%] truncate font-semibold">{item.who}</span>
            <span className="min-w-0 truncate text-caption text-ink3">
              {[relativeTime(item.at, locale), item.where].filter(Boolean).join(" · ")}
            </span>
          </span>
          <p
            className={`selectable line-clamp-[12] whitespace-pre-wrap wrap-anywhere ${item.out ? "" : "text-ink2"}`}
            title={item.body}
          >
            {item.body}
          </p>
        </div>
      ))}
    </div>
  );
}

/** One line to the work under way, the way a follow-up in its thread reaches it. */
function Tell({ agentId, taskId, onSent }: { agentId: string; taskId: string; onSent: () => void }) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const send = async () => {
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true);
    setResult(null);
    try {
      await api.tellTask(agentId, taskId, words);
      setText("");
      setResult({ ok: true, text: t("taskPage.sent") });
      onSent();
    } catch (error) {
      setResult({ ok: false, text: errorText(t, error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-1.5 border-t border-line bg-bg2 px-3 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <div className="flex items-center gap-2">
        <Input
          aria-label={t("taskPage.tellLabel")}
          placeholder={t("taskPage.tellPlaceholder")}
          value={text}
          maxLength={4000}
          disabled={busy}
          // Enter sends; not while an input method is still composing.
          onKeyDown={(event) => {
            if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
          }}
          onChange={(event) => {
            setText(event.target.value);
            if (result?.ok) setResult(null);
          }}
          className="min-w-0 flex-1"
        />
        <Button type="submit" variant="primary" disabled={busy || !text.trim()}>
          {t("taskPage.send")}
        </Button>
      </div>
      <p role="status" className={`px-1 text-caption ${result && !result.ok ? "text-red" : "text-ink3"}`}>
        {result ? result.text : t("taskPage.talkHint")}
      </p>
    </form>
  );
}

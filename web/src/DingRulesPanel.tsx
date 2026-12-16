import { type ChangeEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  type AgentView,
  api,
  type BlockedSendContact,
  type DingRulesConfig,
  type OutboundDraft,
  type OutboundPolicyMode,
} from "./api.ts";
import { errorText, useI18n } from "./i18n.ts";
import { PlatformIcon } from "./platforms.tsx";
import {
  Button,
  Field,
  Group,
  GroupRow,
  Input,
  Problem,
  Section,
  Segmented,
  Select,
  shortDateTime,
  Textarea,
} from "./ui.tsx";

const INTERVAL_PRESETS = [1, 5, 15, 30, 60] as const;

type SaveState =
  | { kind: "idle" }
  | { kind: "dirty" }
  | { kind: "saving" }
  | { kind: "saved"; notice: string }
  | { kind: "error"; message: string };

function splitCommaList(raw: string): string[] {
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function RuleRow({
  title,
  sub,
  htmlFor,
  children,
}: {
  title: string;
  sub?: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <GroupRow>
      <div className="min-w-0 flex-1 pr-3">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block cursor-pointer text-body text-ink">
            {title}
          </label>
        ) : (
          <div className="text-body text-ink">{title}</div>
        )}
        {sub ? <div className="text-caption text-ink3">{sub}</div> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </GroupRow>
  );
}

function CheckRow({
  title,
  sub,
  checked,
  onChange,
}: {
  title: string;
  sub?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <RuleRow title={title} sub={sub} htmlFor={id}>
      <input
        id={id}
        type="checkbox"
        className="h-4 w-4 cursor-pointer accent-accent"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
    </RuleRow>
  );
}

function RulesSkeleton() {
  return (
    <div className="flex flex-col gap-7" aria-busy="true">
      <div className="h-24 animate-pulse rounded-card border border-line bg-card/60" />
      <div className="h-56 animate-pulse rounded-card border border-line bg-card/60" />
      <div className="h-56 animate-pulse rounded-card border border-line bg-card/60" />
    </div>
  );
}

export function DingRulesPanel({
  agent,
  chats,
  onPendingChange,
}: {
  agent: AgentView;
  chats: readonly { id: string; name: string | null; kind: "dm" | "group" | "thread"; platform: string }[];
  onPendingChange?: (count: number) => void;
}) {
  const { t, locale } = useI18n();
  const [config, setConfig] = useState<DingRulesConfig | null>(null);
  const [bannedWordsText, setBannedWordsText] = useState("");
  const [ownerAliasesText, setOwnerAliasesText] = useState("");
  const [policies, setPolicies] = useState<Record<string, OutboundPolicyMode>>({});
  const [blocked, setBlocked] = useState<BlockedSendContact[]>([]);
  const [drafts, setDrafts] = useState<OutboundDraft[]>([]);
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({});
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });
  const [auxError, setAuxError] = useState<string | null>(null);
  const [busyDraft, setBusyDraft] = useState<string | null>(null);

  const [blockName, setBlockName] = useState("");
  const [blockPlatformId, setBlockPlatformId] = useState("");
  const [blockAliases, setBlockAliases] = useState("");
  const [blockValidation, setBlockValidation] = useState<string | null>(null);
  const blockNameId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const syncTextInputs = useCallback((cfg: DingRulesConfig) => {
    setBannedWordsText(cfg.outbound.bannedWords.join(", "));
    setOwnerAliasesText(cfg.triggers.ownerAliases.join(", "));
  }, []);

  /** Refresh live drafts, blacklist, and per-chat policies without clobbering unsaved rule edits. */
  const loadAux = useCallback(async () => {
    try {
      const [safetyRes, draftRes] = await Promise.all([api.safety(agent.id), api.drafts(agent.id)]);
      setPolicies(safetyRes.policies);
      setBlocked(safetyRes.blocked);
      setDrafts(draftRes.drafts);
      onPendingChange?.(draftRes.pending);
    } catch (e) {
      setAuxError(errorText(t, e));
    }
  }, [agent.id, onPendingChange, t]);

  const loadConfig = useCallback(async () => {
    try {
      const cfgRes = await api.dingConfig(agent.id);
      setConfig(cfgRes.config);
      syncTextInputs(cfgRes.config);
      setSaveState({ kind: "idle" });
      setAuxError(null);
    } catch (e) {
      setSaveState({ kind: "error", message: errorText(t, e) });
    }
  }, [agent.id, syncTextInputs, t]);

  useEffect(() => {
    void loadConfig();
    void loadAux();
    const timer = setInterval(() => void loadAux(), 5000);
    return () => clearInterval(timer);
  }, [loadConfig, loadAux]);

  useEffect(() => {
    if (saveState.kind !== "dirty") return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [saveState.kind]);

  const patchConfig = (updater: (cur: DingRulesConfig) => DingRulesConfig) => {
    setConfig((cur) => (cur ? updater(cur) : cur));
    setSaveState({ kind: "dirty" });
  };

  const saveConfig = async () => {
    if (!config || saveState.kind === "saving") return;
    setSaveState({ kind: "saving" });
    setAuxError(null);
    try {
      const nextPayload: DingRulesConfig = {
        ...config,
        triggers: { ...config.triggers, ownerAliases: splitCommaList(ownerAliasesText) },
        outbound: { ...config.outbound, bannedWords: splitCommaList(bannedWordsText) },
      };
      const res = await api.setDingConfig(agent.id, nextPayload);
      setConfig(res.config);
      syncTextInputs(res.config);
      setSaveState({ kind: "saved", notice: t("rules.saved") });
    } catch (e) {
      setSaveState({ kind: "error", message: errorText(t, e) });
    }
  };

  const handleExportPreset = async () => {
    setAuxError(null);
    try {
      const preset = await api.exportDingConfig(agent.id);
      const blob = new Blob([`${JSON.stringify(preset, null, 2)}\n`], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `mingle-ding-rules-${agent.slug || "preset"}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setSaveState({ kind: "saved", notice: t("rules.exported") });
    } catch (e) {
      setAuxError(errorText(t, e));
    }
  };

  const handleImportPreset = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setAuxError(null);
    try {
      const parsed: unknown = JSON.parse(await file.text());
      const res = await api.importDingConfig(agent.id, parsed);
      setConfig(res.config);
      syncTextInputs(res.config);
      setSaveState({ kind: "saved", notice: t("rules.imported") });
    } catch (err) {
      setAuxError(err instanceof SyntaxError ? t("rules.importInvalid") : errorText(t, err));
    }
  };

  const handleApprove = async (draft: OutboundDraft, setChatAuto: boolean) => {
    setBusyDraft(draft.id);
    setAuxError(null);
    try {
      const body = draftEdits[draft.id] ?? draft.body;
      await api.approveDraft(agent.id, draft.id, { body, setChatAuto });
      await loadAux();
    } catch (e) {
      setAuxError(errorText(t, e));
    } finally {
      setBusyDraft(null);
    }
  };

  const handleDiscard = async (draftId: string) => {
    setBusyDraft(draftId);
    setAuxError(null);
    try {
      await api.discardDraft(agent.id, draftId);
      await loadAux();
    } catch (e) {
      setAuxError(errorText(t, e));
    } finally {
      setBusyDraft(null);
    }
  };

  const handleAddBlocked = async () => {
    if (!blockName.trim()) {
      setBlockValidation(t("rules.blacklistNameRequired"));
      document.getElementById(blockNameId)?.focus();
      return;
    }
    setBlockValidation(null);
    setAuxError(null);
    try {
      const aliases = splitCommaList(blockAliases);
      await api.addBlockedContact(agent.id, {
        name: blockName.trim(),
        ...(blockPlatformId.trim() ? { platformId: blockPlatformId.trim() } : {}),
        ...(aliases.length ? { aliases } : {}),
      });
      setBlockName("");
      setBlockPlatformId("");
      setBlockAliases("");
      await loadAux();
    } catch (e) {
      setAuxError(errorText(t, e));
    }
  };

  const handleRemoveBlocked = async (id: string) => {
    setAuxError(null);
    try {
      await api.removeBlockedContact(agent.id, id);
      await loadAux();
    } catch (e) {
      setAuxError(errorText(t, e));
    }
  };

  const handleChatPolicy = async (chatId: string, mode: OutboundPolicyMode) => {
    setAuxError(null);
    try {
      await api.setChatOutboundPolicy(agent.id, chatId, mode);
      setPolicies((prev) => ({ ...prev, [chatId]: mode }));
    } catch (e) {
      setAuxError(errorText(t, e));
    }
  };

  if (!config) {
    return saveState.kind === "error" ? (
      <div className="flex flex-col gap-3">
        <Problem title={saveState.message} />
        <div>
          <Button small onClick={() => void loadConfig()}>
            {t("rules.retry")}
          </Button>
        </div>
      </div>
    ) : (
      <RulesSkeleton />
    );
  }

  const topError = saveState.kind === "error" ? saveState.message : auxError;
  const pendingDrafts = drafts.filter((d) => d.status === "pending");
  const knownChatIds = new Set(chats.map((c) => c.id));
  const imChats = [
    ...chats.filter((c) => c.platform !== "local"),
    ...Object.keys(policies)
      .filter((id) => !knownChatIds.has(id))
      .map((id) => ({ id, name: id, kind: "group" as const, platform: "dingtalk-personal" })),
  ];

  return (
    <div className="flex flex-col gap-8">
      {topError ? <Problem title={topError} /> : null}

      {/* 1. Pending Draft Approval Queue */}
      <Section title={t("rules.draftsTitle", { count: String(pendingDrafts.length) })}>
        {pendingDrafts.length === 0 ? (
          <p className="text-small text-ink3">{t("rules.draftsEmpty")}</p>
        ) : (
          <div className="flex flex-col gap-3">
            {pendingDrafts.map((d) => {
              const value = draftEdits[d.id] ?? d.body;
              const disabled = busyDraft === d.id;
              return (
                <div key={d.id} className="flex flex-col gap-2.5 rounded-card border border-line bg-card p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <PlatformIcon platform={d.platform} size={20} />
                      <span className="truncate text-body font-medium text-ink">{d.chatName || d.chatId}</span>
                    </div>
                    <span className="shrink-0 text-caption tabular-nums text-ink3">
                      {shortDateTime(d.createdAt, locale)}
                    </span>
                  </div>
                  <Textarea
                    rows={3}
                    value={value}
                    disabled={disabled}
                    onChange={(e) => setDraftEdits((prev) => ({ ...prev, [d.id]: e.target.value }))}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="primary" small disabled={disabled} onClick={() => void handleApprove(d, false)}>
                      {t("rules.draftApprove")}
                    </Button>
                    <Button small disabled={disabled} onClick={() => void handleApprove(d, true)}>
                      {t("rules.draftApproveAndAuto")}
                    </Button>
                    <Button small variant="danger" disabled={disabled} onClick={() => void handleDiscard(d.id)}>
                      {t("rules.draftDiscard")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Section>

      {/* 2. Listen Mode & Cadence */}
      <Section title={t("rules.listenTitle")}>
        <Group>
          <RuleRow title={t("rules.listenMode")}>
            <Segmented
              label={t("rules.listenMode")}
              value={config.listen.mode}
              onChange={(mode) => patchConfig((c) => ({ ...c, listen: { ...c.listen, mode } }))}
              options={[
                { value: "stream", label: t("rules.listenStream") },
                { value: "poll", label: t("rules.listenPoll") },
              ]}
            />
          </RuleRow>
          <GroupRow>
            <div className="flex w-full flex-col gap-2">
              <div>
                <div className="text-body text-ink">{t("rules.listenInterval")}</div>
                <div className="text-caption text-ink3">{t("rules.listenIntervalSub")}</div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {INTERVAL_PRESETS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => patchConfig((c) => ({ ...c, listen: { ...c.listen, intervalMinutes: m } }))}
                    className={`h-7 rounded-full border px-2.5 text-caption tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
                      config.listen.intervalMinutes === m
                        ? "border-accent bg-accent-tint font-medium text-accent"
                        : "border-line2 text-ink2 hover:border-accent"
                    }`}
                  >
                    {m === 60 ? t("rules.interval1h") : t("rules.intervalMin", { min: String(m) })}
                  </button>
                ))}
                <div className="flex items-center gap-1.5 pl-1">
                  <Input
                    type="number"
                    min={1}
                    max={1440}
                    aria-label={t("rules.listenInterval")}
                    className="!w-20 tabular-nums"
                    value={config.listen.intervalMinutes}
                    onChange={(e) =>
                      patchConfig((c) => ({
                        ...c,
                        listen: { ...c.listen, intervalMinutes: Math.max(1, Number(e.target.value) || 1) },
                      }))
                    }
                  />
                  <span className="text-caption text-ink3">{t("rules.intervalUnit")}</span>
                </div>
              </div>
            </div>
          </GroupRow>
          <CheckRow
            title={t("rules.fallbackPoll")}
            checked={config.listen.fallbackToPoll}
            onChange={(checked) => patchConfig((c) => ({ ...c, listen: { ...c.listen, fallbackToPoll: checked } }))}
          />
          <CheckRow
            title={t("rules.workHoursOnly")}
            sub={t("rules.workHoursOnlySub")}
            checked={config.listen.workHoursOnly}
            onChange={(checked) => patchConfig((c) => ({ ...c, listen: { ...c.listen, workHoursOnly: checked } }))}
          />
          {config.listen.workHoursOnly ? (
            <GroupRow>
              <div className="flex w-full flex-wrap items-center gap-3 text-caption text-ink2">
                {config.listen.workWindows.map((win, idx) => (
                  <div key={idx === 0 ? "morning" : `window-${idx}`} className="flex items-center gap-1.5">
                    <span>{idx === 0 ? t("rules.workWindowMorning") : t("rules.workWindowAfternoon")}</span>
                    <Input
                      type="time"
                      className="!w-28 tabular-nums"
                      value={win.start}
                      onChange={(e) => {
                        const val = e.target.value;
                        patchConfig((c) => ({
                          ...c,
                          listen: {
                            ...c.listen,
                            workWindows: c.listen.workWindows.map((w, i) => (i === idx ? { ...w, start: val } : w)),
                          },
                        }));
                      }}
                    />
                    <span>–</span>
                    <Input
                      type="time"
                      className="!w-28 tabular-nums"
                      value={win.end}
                      onChange={(e) => {
                        const val = e.target.value;
                        patchConfig((c) => ({
                          ...c,
                          listen: {
                            ...c.listen,
                            workWindows: c.listen.workWindows.map((w, i) => (i === idx ? { ...w, end: val } : w)),
                          },
                        }));
                      }}
                    />
                  </div>
                ))}
              </div>
            </GroupRow>
          ) : null}
        </Group>
      </Section>

      {/* 3. Triggers & Noise Filtering */}
      <Section title={t("rules.triggersTitle")}>
        <Group>
          <CheckRow
            title={t("rules.triggerAtMe")}
            checked={config.triggers.atMe}
            onChange={(checked) => patchConfig((c) => ({ ...c, triggers: { ...c.triggers, atMe: checked } }))}
          />
          <CheckRow
            title={t("rules.triggerQuoteMe")}
            checked={config.triggers.quoteMe}
            onChange={(checked) => patchConfig((c) => ({ ...c, triggers: { ...c.triggers, quoteMe: checked } }))}
          />
          <CheckRow
            title={t("rules.triggerDm")}
            checked={config.triggers.directMessage}
            onChange={(checked) => patchConfig((c) => ({ ...c, triggers: { ...c.triggers, directMessage: checked } }))}
          />
          <CheckRow
            title={t("rules.triggerAtAll")}
            checked={config.triggers.atAll}
            onChange={(checked) => patchConfig((c) => ({ ...c, triggers: { ...c.triggers, atAll: checked } }))}
          />
          <CheckRow
            title={t("rules.ignoreAcks")}
            sub={t("rules.ignoreAcksSub")}
            checked={config.noise.ignoreAcks}
            onChange={(checked) => patchConfig((c) => ({ ...c, noise: { ...c.noise, ignoreAcks: checked } }))}
          />
          <RuleRow title={t("rules.staleHours")} sub={t("rules.staleHoursSub")}>
            <Select
              value={String(config.noise.staleHours)}
              onChange={(e) =>
                patchConfig((c) => ({ ...c, noise: { ...c.noise, staleHours: Number(e.target.value) } }))
              }
            >
              <option value="6">6h</option>
              <option value="12">12h</option>
              <option value="24">24h</option>
              <option value="48">48h</option>
            </Select>
          </RuleRow>
        </Group>
        <div className="mt-3">
          <Field label={t("rules.ownerAliases")} hint={t("rules.ownerAliasesHint")}>
            <Input
              value={ownerAliasesText}
              placeholder={t("rules.ownerAliasesPlaceholder")}
              onChange={(e) => {
                setOwnerAliasesText(e.target.value);
                setSaveState({ kind: "dirty" });
              }}
            />
          </Field>
        </div>
      </Section>

      {/* 4. Outbound Safety & Style */}
      <Section title={t("rules.safetyTitle")}>
        <Group>
          <RuleRow title={t("rules.defaultGroupMode")} sub={t("rules.defaultGroupModeSub")}>
            <Select
              value={config.outbound.defaultNewGroupMode}
              onChange={(e) =>
                patchConfig((c) => ({
                  ...c,
                  outbound: { ...c.outbound, defaultNewGroupMode: e.target.value as OutboundPolicyMode },
                }))
              }
            >
              <option value="draft">{t("rules.policyDraft")}</option>
              <option value="auto">{t("rules.policyAuto")}</option>
              <option value="nosend">{t("rules.policyNosend")}</option>
              <option value="exclude">{t("rules.policyExclude")}</option>
            </Select>
          </RuleRow>
          <RuleRow title={t("rules.defaultDmMode")}>
            <Select
              value={config.outbound.defaultNewDmMode}
              onChange={(e) =>
                patchConfig((c) => ({
                  ...c,
                  outbound: { ...c.outbound, defaultNewDmMode: e.target.value as OutboundPolicyMode },
                }))
              }
            >
              <option value="draft">{t("rules.policyDraft")}</option>
              <option value="auto">{t("rules.policyAuto")}</option>
              <option value="nosend">{t("rules.policyNosend")}</option>
              <option value="exclude">{t("rules.policyExclude")}</option>
            </Select>
          </RuleRow>
          <CheckRow
            title={t("rules.failClosed")}
            sub={t("rules.failClosedSub")}
            checked={config.outbound.failClosedOnUnknownMembers}
            onChange={(checked) =>
              patchConfig((c) => ({ ...c, outbound: { ...c.outbound, failClosedOnUnknownMembers: checked } }))
            }
          />
          <CheckRow
            title={t("rules.blockPlainAt")}
            sub={t("rules.blockPlainAtSub")}
            checked={config.outbound.blockPlainAt}
            onChange={(checked) => patchConfig((c) => ({ ...c, outbound: { ...c.outbound, blockPlainAt: checked } }))}
          />
          <CheckRow
            title={t("rules.aiTag")}
            checked={config.outbound.aiTag}
            onChange={(checked) => patchConfig((c) => ({ ...c, outbound: { ...c.outbound, aiTag: checked } }))}
          />
          <CheckRow
            title={t("rules.preferQuoteReply")}
            checked={config.outbound.preferQuoteReply}
            onChange={(checked) =>
              patchConfig((c) => ({ ...c, outbound: { ...c.outbound, preferQuoteReply: checked } }))
            }
          />
        </Group>

        <div className="mt-3 flex flex-col gap-3">
          <Field label={t("rules.bannedWords")} hint={t("rules.bannedWordsHint")}>
            <Input
              value={bannedWordsText}
              placeholder={t("rules.bannedWordsPlaceholder")}
              onChange={(e) => {
                setBannedWordsText(e.target.value);
                setSaveState({ kind: "dirty" });
              }}
            />
          </Field>
          <Field label={t("rules.styleHint")}>
            <Textarea
              rows={2}
              value={config.outbound.styleHint}
              onChange={(e) => patchConfig((c) => ({ ...c, outbound: { ...c.outbound, styleHint: e.target.value } }))}
            />
          </Field>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2.5">
          <Button variant="primary" disabled={saveState.kind === "saving"} onClick={() => void saveConfig()}>
            {saveState.kind === "saving" ? t("rules.saving") : t("rules.save")}
          </Button>
          <Button small onClick={() => void handleExportPreset()}>
            {t("rules.exportPreset")}
          </Button>
          <Button small onClick={() => fileInputRef.current?.click()}>
            {t("rules.importPreset")}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => void handleImportPreset(e)}
          />
          {saveState.kind === "dirty" ? <span className="text-caption text-ink3">{t("rules.unsaved")}</span> : null}
          {saveState.kind === "saved" ? <span className="text-small text-green">{saveState.notice}</span> : null}
        </div>
      </Section>

      {/* 5. Global No-Send Blacklist */}
      <Section title={t("rules.blacklistTitle")}>
        <p className="mb-2.5 text-caption text-ink3">{t("rules.blacklistNote")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={blockNameId}
            className="!w-36"
            placeholder={t("rules.blacklistName")}
            value={blockName}
            onChange={(e) => {
              setBlockName(e.target.value);
              if (blockValidation) setBlockValidation(null);
            }}
          />
          <Input
            className="!w-48"
            placeholder={t("rules.blacklistId")}
            value={blockPlatformId}
            onChange={(e) => setBlockPlatformId(e.target.value)}
          />
          <Input
            className="min-w-[140px] flex-1"
            placeholder={t("rules.blacklistAliases")}
            value={blockAliases}
            onChange={(e) => setBlockAliases(e.target.value)}
          />
          <Button small variant="primary" onClick={() => void handleAddBlocked()}>
            {t("rules.blacklistAdd")}
          </Button>
        </div>
        {blockValidation ? <p className="mt-1.5 text-caption text-red">{blockValidation}</p> : null}
        {blocked.length === 0 ? (
          <p className="mt-2 text-small text-ink3">{t("rules.blacklistEmpty")}</p>
        ) : (
          <Group className="mt-2">
            {blocked.map((b) => (
              <RuleRow
                key={b.id}
                title={b.name}
                sub={[b.platformId, b.aliases.length ? b.aliases.join(" / ") : null, b.reason]
                  .filter(Boolean)
                  .join(" · ")}
              >
                <Button small variant="danger" onClick={() => void handleRemoveBlocked(b.id)}>
                  {t("rules.blacklistRemove")}
                </Button>
              </RuleRow>
            ))}
          </Group>
        )}
      </Section>

      {/* 6. Per-Chat Outbound Policy */}
      {imChats.length > 0 ? (
        <Section title={t("rules.chatPoliciesTitle")}>
          <Group>
            {imChats.map((chat) => {
              const mode =
                policies[chat.id] ??
                (chat.kind === "dm" ? config.outbound.defaultNewDmMode : config.outbound.defaultNewGroupMode);
              return (
                <RuleRow
                  key={chat.id}
                  title={chat.name || chat.id}
                  sub={chat.kind === "dm" ? t("rules.chatKindDm") : t("rules.chatKindGroup")}
                >
                  <Select
                    value={mode}
                    onChange={(e) => void handleChatPolicy(chat.id, e.target.value as OutboundPolicyMode)}
                  >
                    <option value="draft">{t("rules.policyDraft")}</option>
                    <option value="auto">{t("rules.policyAuto")}</option>
                    <option value="nosend">{t("rules.policyNosend")}</option>
                    <option value="exclude">{t("rules.policyExclude")}</option>
                  </Select>
                </RuleRow>
              );
            })}
          </Group>
        </Section>
      ) : null}
    </div>
  );
}

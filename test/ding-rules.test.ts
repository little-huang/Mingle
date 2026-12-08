import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACK_WORDS,
  DEFAULT_WORK_WINDOWS,
  defaultDingRulesConfig,
  exportSanitizedPreset,
  findBannedWords,
  isAckMessage,
  isStaleMessage,
  isWithinWorkHours,
  normalizeDingRulesConfig,
  parseRulesPreset,
  RULES_PRESET_SCHEMA,
  shouldChaseReplyWatch,
  workHoursElapsedMs,
} from "../src/core/ding-rules.ts";

describe("ding-rules", () => {
  it("normalizes partial patches and clamps invalid values safely", () => {
    const base = defaultDingRulesConfig();
    expect(base.listen.mode).toBe("stream");
    expect(base.listen.intervalMinutes).toBe(5);
    expect(base.outbound.defaultNewGroupMode).toBe("draft");
    expect(base.outbound.failClosedOnUnknownMembers).toBe(true);

    const next = normalizeDingRulesConfig(
      {
        listen: { mode: "poll", intervalMinutes: 60, workWindows: [{ start: "18:00", end: "09:00" }] },
        noise: { staleHours: 999 },
        outbound: { bannedWords: [" 内部词 ", "", "内部词", "敏感名"] },
      },
      base,
    );
    expect(next.listen.mode).toBe("poll");
    expect(next.listen.intervalMinutes).toBe(60);
    // Invalid reversed window falls back to base windows.
    expect(next.listen.workWindows).toEqual(DEFAULT_WORK_WINDOWS);
    expect(next.noise.staleHours).toBe(168);
    expect(next.outbound.bannedWords).toEqual(["内部词", "敏感名"]);
  });

  it("identifies pure acknowledgement messages without catching substantive replies", () => {
    expect(isAckMessage("收到！", DEFAULT_ACK_WORDS)).toBe(true);
    expect(isAckMessage("  OK!! ", DEFAULT_ACK_WORDS)).toBe(true);
    expect(isAckMessage("👌", DEFAULT_ACK_WORDS)).toBe(true);
    expect(isAckMessage("收到，但是测试环境还有个报错", DEFAULT_ACK_WORDS)).toBe(false);
    expect(isAckMessage("", DEFAULT_ACK_WORDS)).toBe(false);
  });

  it("detects stale backlog messages past staleHours", () => {
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    expect(isStaleMessage(now - 25 * 3_600_000, now, 24)).toBe(true);
    expect(isStaleMessage(now - 2 * 3_600_000, now, 24)).toBe(false);
  });

  it("measures work hours across lunch breaks and weekends", () => {
    const workDays = [1, 2, 3, 4, 5];
    // Tuesday 2026-12-08 10:00 -> 15:00 local time: 2h morning (10:00-12:00) + 1.5h afternoon (13:30-15:00) = 3.5h
    const start = new Date(2026, 11, 8, 10, 0, 0);
    const end = new Date(2026, 11, 8, 15, 0, 0);
    expect(isWithinWorkHours(start, workDays, DEFAULT_WORK_WINDOWS)).toBe(true);
    expect(isWithinWorkHours(new Date(2026, 11, 8, 12, 30, 0), workDays, DEFAULT_WORK_WINDOWS)).toBe(false);
    expect(isWithinWorkHours(new Date(2026, 11, 12, 10, 0, 0), workDays, DEFAULT_WORK_WINDOWS)).toBe(false); // Saturday
    expect(workHoursElapsedMs(start.getTime(), end.getTime(), workDays, DEFAULT_WORK_WINDOWS)).toBe(3.5 * 3_600_000);
  });

  it("decides reply-watch chases and escalations inside work hours only", () => {
    const workDays = [1, 2, 3, 4, 5];
    const start = new Date(2026, 11, 8, 10, 0, 0).getTime();
    const after90m = new Date(2026, 11, 8, 11, 30, 0).getTime();
    const lunch = new Date(2026, 11, 8, 12, 30, 0).getTime();

    expect(
      shouldChaseReplyWatch({
        urgency: "urgent",
        chaseCount: 0,
        maxChases: 2,
        lastActivityAt: start,
        nowMs: after90m,
        workDays,
        workWindows: DEFAULT_WORK_WINDOWS,
      }),
    ).toBe("chase");

    expect(
      shouldChaseReplyWatch({
        urgency: "urgent",
        chaseCount: 0,
        maxChases: 2,
        lastActivityAt: start,
        nowMs: lunch,
        workDays,
        workWindows: DEFAULT_WORK_WINDOWS,
      }),
    ).toBe("none");

    expect(
      shouldChaseReplyWatch({
        urgency: "urgent",
        chaseCount: 2,
        maxChases: 2,
        lastActivityAt: start,
        nowMs: new Date(2026, 11, 8, 14, 30, 0).getTime(),
        workDays,
        workWindows: DEFAULT_WORK_WINDOWS,
      }),
    ).toBe("escalate");
  });

  it("finds banned words in outbound text", () => {
    expect(findBannedWords("这是给内部代号的回复", ["内部代号", "禁用词"])).toEqual(["内部代号"]);
    expect(findBannedWords("正常业务回复", ["内部代号"])).toEqual([]);
  });

  it("exports sanitized presets without personal aliases/banned words and preserves local fields on import", () => {
    const source = normalizeDingRulesConfig({
      listen: { mode: "poll", intervalMinutes: 15, workHoursOnly: true },
      triggers: { ownerAliases: ["私人花名"] },
      outbound: { bannedWords: ["内部敏感词"], styleHint: "简洁大白话" },
    });
    const preset = exportSanitizedPreset(source, "Team Standard");
    expect(preset.schema).toBe(RULES_PRESET_SCHEMA);
    expect(preset.config.triggers.ownerAliases).toEqual([]);
    expect(preset.config.outbound.bannedWords).toEqual([]);
    expect(preset.config.listen.intervalMinutes).toBe(15);

    const localCurrent = normalizeDingRulesConfig({
      triggers: { ownerAliases: ["我的花名"] },
      outbound: { bannedWords: ["我的禁词"] },
    });
    const merged = parseRulesPreset(preset, localCurrent);
    expect(merged).toBeDefined();
    expect(merged?.listen.mode).toBe("poll");
    expect(merged?.listen.intervalMinutes).toBe(15);
    expect(merged?.listen.workHoursOnly).toBe(true);
    expect(merged?.outbound.styleHint).toBe("简洁大白话");
    expect(merged?.triggers.ownerAliases).toEqual(["我的花名"]);
    expect(merged?.outbound.bannedWords).toEqual(["我的禁词"]);
    expect(parseRulesPreset("not-an-object", localCurrent)).toBeUndefined();
  });
});

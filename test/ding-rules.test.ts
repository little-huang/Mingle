import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import { Store } from "../src/store/store.ts";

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
    // Tuesday 2026-12-08 10:00 -> 15:00 local time: 2h morning (10:00-12:00) + 2h afternoon (13:00-15:00) = 4h
    const start = new Date(2026, 11, 8, 10, 0, 0);
    const end = new Date(2026, 11, 8, 15, 0, 0);
    expect(isWithinWorkHours(start, workDays, DEFAULT_WORK_WINDOWS)).toBe(true);
    expect(isWithinWorkHours(new Date(2026, 11, 8, 12, 30, 0), workDays, DEFAULT_WORK_WINDOWS)).toBe(false);
    expect(isWithinWorkHours(new Date(2026, 11, 12, 10, 0, 0), workDays, DEFAULT_WORK_WINDOWS)).toBe(false); // Saturday
    expect(workHoursElapsedMs(start.getTime(), end.getTime(), workDays, DEFAULT_WORK_WINDOWS)).toBe(4 * 3_600_000);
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

  it("upgrades legacy Mingle Ding v0.4.24 (v38) and v0.4.26 (v41) databases losslessly to upstream v47", () => {
    const migrationsDir = join(process.cwd(), "src/store/migrations");
    const files = readdirSync(migrationsDir)
      .filter((f) => /^\d+_.+\.sql$/.test(f))
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
    const latestVersion = Number.parseInt(files.at(-1) as string, 10);

    for (const legacyVersion of [38, 41]) {
      const dir = mkdtempSync(join(tmpdir(), `mingle-ding-legacy-v${legacyVersion}-`));
      try {
        const dbPath = join(dir, "mingle.db");
        const raw = new DatabaseSync(dbPath);
        raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
        // Apply pure upstream 001..037, then simulate legacy Mingle Ding schema at user_version = 38 or 41
        // (WITHOUT upstream 038_agent_effort, 039_bot_turn_limit, 040_group_progress, 041_telemetry).
        for (const f of files) {
          const v = Number.parseInt(f, 10);
          if (v > 37) break;
          raw.exec(readFileSync(join(migrationsDir, f), "utf8"));
        }
        raw.exec(`
          CREATE TABLE agent_ding_config (
            agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
            config_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          ) STRICT;
          INSERT INTO agents (id, slug, name, harness, model, created_at, updated_at)
            VALUES ('a-legacy', 'legacy', 'Legacy Bot', 'codex', 'gpt-5', 1000, 1000);
          INSERT INTO agent_ding_config (agent_id, config_json, updated_at)
            VALUES ('a-legacy', '{"listen":{"mode":"poll","intervalMinutes":15}}', 1000);
          PRAGMA user_version = ${legacyVersion};
        `);
        raw.close();

        // Opening with Store must repair missing upstream 038..legacyVersion objects, run remaining migrations,
        // and preserve existing agent_ding_config data.
        const store = new Store(dbPath);
        const version = Number(
          (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        );
        expect(version).toBe(latestVersion);

        const agentCols = new Set(
          (store.db.prepare("PRAGMA table_info(agents)").all() as { name: string }[]).map((r) => r.name),
        );
        expect(agentCols.has("effort")).toBe(true);
        expect(agentCols.has("max_lines")).toBe(true);

        const chatCols = new Set(
          (store.db.prepare("PRAGMA table_info(chats)").all() as { name: string }[]).map((r) => r.name),
        );
        expect(chatCols.has("bot_turn_limit")).toBe(true);
        expect(chatCols.has("group_progress")).toBe(true);

        const tables = new Set(
          (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
            (r) => r.name,
          ),
        );
        expect(tables.has("telemetry")).toBe(true);
        expect(tables.has("reply_watches")).toBe(true);
        expect(tables.has("message_platform_ids")).toBe(true);

        const { config, explicit } = store.dingConfig("a-legacy");
        expect(explicit).toBe(true);
        expect(config.listen.mode).toBe("poll");
        expect(config.listen.intervalMinutes).toBe(15);
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

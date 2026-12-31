import { MingleError } from "./errors.ts";

/**
 * Quiet hours of an agent (docs/spec.md 4.6 "免打扰时段"): a daily window in the computer's local
 * time during which Mingle holds back what would wake the agent on its own — reminders that are not
 * urgent, and plain heard stretches in groups — until the window ends. People who write to the agent
 * directly, @ it or reply to it are never held. Pure.
 */

/** A window as stored and shown: `HH:MM-HH:MM`, e.g. `00:30-08:30` or `23:00-07:00` across midnight. */
export type QuietHours = string;

const WINDOW = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;
const HINT = "give a window like 00:30-08:30 (local time, it may cross midnight), or off";

/** Minutes after midnight of a window's start and end; undefined for anything else. */
function bounds(window: string): { start: number; end: number } | undefined {
  const m = WINDOW.exec(window.trim());
  if (!m) return undefined;
  const [sh, sm, eh, em] = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return undefined;
  const start = sh * 60 + sm;
  const end = eh * 60 + em;
  return start === end ? undefined : { start, end };
}

const pad = (n: number) => String(n).padStart(2, "0");
const hhmm = (minutes: number) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

/**
 * What the owner or the agent gave: a window, normalized to `HH:MM-HH:MM`, or null for "off" (also
 * `null` or an empty string). Anything else fails with `quiet_invalid`.
 */
export function parseQuiet(value: unknown): QuietHours | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new MingleError("quiet_invalid", HINT);
  const text = value.trim();
  if (!text || text.toLowerCase() === "off") return null;
  const b = bounds(text);
  if (!b) throw new MingleError("quiet_invalid", HINT);
  return `${hhmm(b.start)}-${hhmm(b.end)}`;
}

/**
 * When the quiet window `now` falls in ends, in local time; undefined when there is no window or
 * `now` is outside it. A window runs from its start (inclusive) to its end (exclusive) and may cross
 * midnight: `23:00-07:00` at 23:30 ends at 07:00 the next day, at 06:00 at 07:00 the same day.
 */
export function quietUntil(window: QuietHours | null | undefined, now: number): number | undefined {
  const b = window ? bounds(window) : undefined;
  if (!b) return undefined;
  const at = new Date(now);
  const minute = at.getHours() * 60 + at.getMinutes();
  const endOn = (dayOffset: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + dayOffset);
    d.setHours(Math.floor(b.end / 60), b.end % 60, 0, 0);
    return d.getTime();
  };
  if (b.start < b.end) return minute >= b.start && minute < b.end ? endOn(0) : undefined;
  if (minute >= b.start) return endOn(1);
  if (minute < b.end) return endOn(0);
  return undefined;
}

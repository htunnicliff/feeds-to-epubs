import type { Schedule } from "./trigger.ts";

/**
 * Wall-clock time math for edition schedules. A schedule names a local time
 * ("06:00 in Europe/London"), so the instant it fires moves with daylight
 * saving: these helpers turn local times into epoch milliseconds.
 */

interface Wall {
  year: number;
  month: number; // 1–12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** The local date and time in `timeZone` at instant `ms`. */
export function wallClock(ms: number, timeZone: string): Wall & { second: number } {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(ms)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_INDEX[parts.weekday ?? ""] ?? 0,
  };
}

/** Offset of `timeZone` from UTC at instant `ms`, in milliseconds. */
function offsetAt(ms: number, timeZone: string): number {
  const w = wallClock(ms, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant a local date and time happens in `timeZone`. When the clocks go
 * back and the time happens twice, the first one wins; when they go forward
 * and it doesn't happen at all, the time just after the gap is used (02:30 on
 * a spring-forward night fires at 03:30).
 */
export function zonedTimeToUtc(
  local: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): number {
  const naive = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  // The offset either side of the target is enough to find every candidate.
  const offsets = new Set([
    offsetAt(naive - 86_400_000, timeZone),
    offsetAt(naive, timeZone),
    offsetAt(naive + 86_400_000, timeZone),
  ]);
  const matches: number[] = [];
  for (const off of offsets) {
    const t = naive - off;
    const w = wallClock(t, timeZone);
    if (
      w.year === local.year &&
      w.month === local.month &&
      w.day === local.day &&
      w.hour === local.hour &&
      w.minute === local.minute
    )
      matches.push(t);
  }
  if (matches.length > 0) return Math.min(...matches);
  // In a gap: shift by the offset in force before it.
  return naive - Math.min(...offsets);
}

/**
 * The first time the schedule fires strictly after `after`, or null for a
 * schedule that never fires. Computing from "now" rather than from the
 * missed slot is what makes catch-up run once after downtime.
 */
export function nextOccurrence(schedule: Schedule, after: number): number | null {
  if (schedule.kind === "none") return null;
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number];
  const today = wallClock(after, schedule.timeZone);
  // Eight days covers a weekly slot that already passed today.
  for (let i = 0; i <= 8; i++) {
    // Date.UTC normalizes day overflow into the next month or year.
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day + i));
    if (schedule.kind === "weekly" && d.getUTCDay() !== schedule.weekday) continue;
    const t = zonedTimeToUtc(
      {
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        hour,
        minute,
      },
      schedule.timeZone,
    );
    if (t > after) return t;
  }
  return null;
}

import { describe, expect, it } from "vite-plus/test";
import { nextOccurrence, wallClock, zonedTimeToUtc } from "../src/core/schedule.ts";

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

describe("zonedTimeToUtc", () => {
  it("converts a local time in winter and summer", () => {
    const winter = { year: 2026, month: 1, day: 15, hour: 6, minute: 30 };
    const summer = { year: 2026, month: 7, day: 15, hour: 6, minute: 30 };
    expect(iso(zonedTimeToUtc(winter, "America/Denver"))).toBe("2026-01-15T13:30:00.000Z");
    expect(iso(zonedTimeToUtc(summer, "America/Denver"))).toBe("2026-07-15T12:30:00.000Z");
    expect(iso(zonedTimeToUtc(summer, "UTC"))).toBe("2026-07-15T06:30:00.000Z");
    expect(iso(zonedTimeToUtc(summer, "Asia/Kolkata"))).toBe("2026-07-15T01:00:00.000Z");
  });

  it("moves a time that doesn't exist to just after the spring-forward gap", () => {
    // 2026-03-08 02:30 never happens in New York; 03:30 EDT does.
    const t = zonedTimeToUtc(
      { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
      "America/New_York",
    );
    expect(iso(t)).toBe("2026-03-08T07:30:00.000Z");
    expect(wallClock(t, "America/New_York")).toMatchObject({ hour: 3, minute: 30 });
  });

  it("takes the first of a time that happens twice when clocks go back", () => {
    // 2026-11-01 01:30 happens in EDT and then again in EST.
    const t = zonedTimeToUtc(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30 },
      "America/New_York",
    );
    expect(iso(t)).toBe("2026-11-01T05:30:00.000Z");
  });
});

describe("nextOccurrence", () => {
  const daily = { kind: "daily", time: "06:00", timeZone: "Europe/London" } as const;

  it("never fires without a schedule", () => {
    expect(nextOccurrence({ kind: "none" }, Date.now())).toBeNull();
  });

  it("fires later today, or tomorrow once today's slot has passed", () => {
    expect(iso(nextOccurrence(daily, Date.parse("2026-12-05T05:59:00Z")))).toBe(
      "2026-12-05T06:00:00.000Z",
    );
    // Exactly at the slot counts as passed: the run for it already started.
    expect(iso(nextOccurrence(daily, Date.parse("2026-12-05T06:00:00Z")))).toBe(
      "2026-12-06T06:00:00.000Z",
    );
  });

  it("keeps the local time across daylight saving", () => {
    // London switches to BST on 2026-03-29; 06:00 local is then 05:00 UTC.
    expect(iso(nextOccurrence(daily, Date.parse("2026-03-28T07:00:00Z")))).toBe(
      "2026-03-29T05:00:00.000Z",
    );
  });

  it("uses the local date, not the UTC date", () => {
    const tokyo = { kind: "daily", time: "07:00", timeZone: "Asia/Tokyo" } as const;
    // 23:00 UTC on the 5th is already 08:00 on the 6th in Tokyo.
    expect(iso(nextOccurrence(tokyo, Date.parse("2026-12-05T23:00:00Z")))).toBe(
      "2026-12-06T22:00:00.000Z",
    );
  });

  it("finds the next matching weekday, including a week ahead", () => {
    const mondays = {
      kind: "weekly",
      time: "08:00",
      weekday: 1,
      timeZone: "America/Denver",
    } as const;
    // Saturday 2026-12-05 → Monday 2026-12-07 08:00 MST.
    expect(iso(nextOccurrence(mondays, Date.parse("2026-12-05T20:00:00Z")))).toBe(
      "2026-12-07T15:00:00.000Z",
    );
    // Monday just after the slot → the Monday after.
    expect(iso(nextOccurrence(mondays, Date.parse("2026-12-07T15:01:00Z")))).toBe(
      "2026-12-14T15:00:00.000Z",
    );
  });

  it("crosses month and year ends", () => {
    const nye = { kind: "daily", time: "00:15", timeZone: "UTC" } as const;
    expect(iso(nextOccurrence(nye, Date.parse("2026-12-31T12:00:00Z")))).toBe(
      "2027-01-01T00:15:00.000Z",
    );
  });
});

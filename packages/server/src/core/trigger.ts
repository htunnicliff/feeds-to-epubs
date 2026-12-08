import * as z from "zod";

export function isTimeZone(tz: string): boolean {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
const TimeZone = z.string().refine(isTimeZone, "Unknown time zone");

export const Schedule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("daily"), time: HHMM, timeZone: TimeZone }),
  z.object({
    kind: z.literal("weekly"),
    time: HHMM,
    weekday: z.number().int().min(0).max(6).describe("0 = Sunday"),
    timeZone: TimeZone,
  }),
]);
export type Schedule = z.infer<typeof Schedule>;

/**
 * When an edition builds on its own. Stored as JSON on the edition and acted
 * on by the scheduler (scheduler.ts); any of these starts a build.
 */
export const Trigger = z.object({
  schedule: Schedule.default({ kind: "none" }),
  /** Build as soon as this many unsent items are waiting. */
  threshold: z.number().int().min(1).max(1000).nullable().default(null),
  /**
   * End every book with a link that builds and sends the next one when
   * opened (see web/next.ts), so editions only arrive as fast as they're read.
   */
  nextLink: z.boolean().default(false),
});
export type Trigger = z.infer<typeof Trigger>;

export const MANUAL_TRIGGER: Trigger = {
  schedule: { kind: "none" },
  threshold: null,
  nextLink: false,
};

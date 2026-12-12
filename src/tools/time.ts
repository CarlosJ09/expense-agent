import { z } from "zod";
import { defineTool } from "./registry.ts";

// Models have no clock; without this tool they guess "today" from their training
// data, which breaks every relative question like "this month".
// The clock is injectable so tests can freeze time.
export function createGetCurrentDateTool(timezone: string, now: () => Date = () => new Date()) {
  return defineTool({
    name: "get_current_date",
    description:
      "Returns today's date (YYYY-MM-DD), weekday and timezone for the user. " +
      'Call this before resolving any relative date such as "today", "this month" or "last week".',
    inputSchema: z.object({}),
    risk: "read",
    async handler() {
      const date = now();
      // en-CA formats dates as YYYY-MM-DD.
      const isoDate = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(date);
      const weekday = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        weekday: "long",
      }).format(date);
      return { date: isoDate, weekday, timezone };
    },
  });
}

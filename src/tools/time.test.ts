import { describe, expect, it } from "vitest";
import { createGetCurrentDateTool } from "./time.ts";

describe("get_current_date", () => {
  it("returns the date in the configured timezone, not UTC", async () => {
    // 02:00 UTC on Jan 1 is still Dec 31 in Santo Domingo (UTC-4).
    const now = () => new Date("2026-01-01T02:00:00Z");
    const tool = createGetCurrentDateTool("America/Santo_Domingo", now);

    expect(await tool.handler({})).toEqual({
      date: "2025-12-31",
      weekday: "Wednesday",
      timezone: "America/Santo_Domingo",
    });
  });
});

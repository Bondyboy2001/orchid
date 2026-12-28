import { describe, expect, test } from "vitest";
import { versionDay, versionTime } from "./noteHistory";

describe("version labels", () => {
  const now = new Date(2026, 9, 23, 14, 0).getTime();
  test("today, yesterday, then the date, with the year once it isn't this one", () => {
    expect(versionDay(new Date(2026, 9, 23, 9, 5).getTime(), now)).toBe("Today");
    expect(versionDay(new Date(2026, 9, 22, 23, 59).getTime(), now)).toBe("Yesterday");
    expect(versionDay(new Date(2026, 9, 2, 8, 0).getTime(), now)).toBe("2 Oct");
    expect(versionDay(new Date(2025, 11, 31, 8, 0).getTime(), now)).toBe("31 Dec 2025");
  });
  test("times are 24-hour, zero-padded", () => {
    expect(versionTime(new Date(2026, 9, 23, 9, 5).getTime())).toBe("09:05");
  });
});

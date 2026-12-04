import { describe, expect, test } from "bun:test";

import { dashboardTimezone } from "./timezone";

describe("dashboard timezone", () => {
  test("returns canonical Area/Location names", () => {
    expect(dashboardTimezone("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(dashboardTimezone("Asia/Calcutta")).toBe("Asia/Calcutta");
  });

  test("maps every supported UTC alias to UTC", () => {
    for (const alias of [
      "UTC",
      "utc",
      "Etc/UTC",
      "Etc/Universal",
      "Etc/Zulu",
      "Universal",
      "Zulu",
      "GMT",
      "Etc/GMT",
      "Etc/Greenwich",
    ]) {
      expect(dashboardTimezone(alias)).toBe("UTC");
    }
  });

  test("refuses names Intl does not know", () => {
    expect(dashboardTimezone("")).toBeNull();
    expect(dashboardTimezone("Mars/Olympus")).toBeNull();
  });

  test("refuses values longer than PostgreSQL timezone names", () => {
    expect(dashboardTimezone(`Area/${"x".repeat(251)}`)).toBeNull();
  });

  test("refuses abbreviations and POSIX timezone names", () => {
    for (const timeZone of ["CET", "EET", "WET", "MET", "EST", "EST5EDT", "GMT0"]) {
      expect(dashboardTimezone(timeZone)).toBeNull();
    }
  });

  test("refuses offset strings and unsafe shapes", () => {
    expect(dashboardTimezone("+05:30")).toBeNull();
    expect(dashboardTimezone("-08:00")).toBeNull();
    expect(dashboardTimezone("1Area/Place")).toBeNull();
    expect(dashboardTimezone("Area/Place.Name")).toBeNull();
    expect(dashboardTimezone("UTC); select 1; --")).toBeNull();
  });
});

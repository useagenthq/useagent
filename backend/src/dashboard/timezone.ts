import { isValidTimezone } from "../schedules/cron";

const UTC_ALIASES = new Set([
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
]);
const AREA_LOCATION = /^[A-Za-z]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;

export function dashboardTimezone(timeZone: string): string | null {
  if (timeZone.length > 255 || !isValidTimezone(timeZone)) return null;
  const canonical = new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
  if (UTC_ALIASES.has(timeZone)) return "UTC";
  // PostgreSQL reads offsets and abbreviations differently, so only Area/Location names are safe here.
  if (!AREA_LOCATION.test(timeZone) || !AREA_LOCATION.test(canonical)) return null;
  return canonical;
}

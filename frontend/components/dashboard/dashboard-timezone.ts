import { extractDashboardSummary, type DashboardSummary } from "./dashboard-data";

export const DASHBOARD_TIMEZONE_COOKIE = "useagent-tz";

const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export function dashboardTimezone(cookieValue: string | undefined): string {
  return cookieValue || "UTC";
}

export function dashboardSummaryPath(cookieValue: string | undefined): string {
  return `/api/dashboard/summary?tz=${encodeURIComponent(dashboardTimezone(cookieValue))}`;
}

export function syncDashboardTimezoneCookie(
  cookieText: string,
  timeZone: string | null | undefined,
  writeCookie: (value: string) => void,
  readCookie: () => string,
  refresh: () => void,
): boolean {
  if (!timeZone) return false;
  const readZone = (value: string) => value
    .split(";")
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(`${DASHBOARD_TIMEZONE_COOKIE}=`))
    ?.slice(DASHBOARD_TIMEZONE_COOKIE.length + 1);
  const current = readZone(cookieText);
  if (current === timeZone) return false;

  writeCookie(
    `${DASHBOARD_TIMEZONE_COOKIE}=${timeZone}; Path=/; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
  );
  if (readZone(readCookie()) !== timeZone) return false;
  refresh();
  return true;
}

export async function loadDashboardSummary(
  getJson: (path: string) => Promise<unknown>,
  cookieValue: string | undefined,
): Promise<DashboardSummary | null> {
  const zoned = extractDashboardSummary(await getJson(dashboardSummaryPath(cookieValue)));
  if (zoned) return zoned;
  return extractDashboardSummary(await getJson("/api/dashboard/summary"));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether value is a canonical hyphenated 8-4-4-4-12 UUID, in either case,
 * with any version or variant digit. These guards keep malformed ids away from
 * Postgres's uuid cast (and turn a 500 into a 400/404); Postgres stores every
 * version and variant, so a version check could only refuse an id the database
 * would take, and the copies used to disagree on which versions to allow.
 */
export function isUuid(value: unknown): boolean {
  return typeof value === "string" && UUID.test(value);
}

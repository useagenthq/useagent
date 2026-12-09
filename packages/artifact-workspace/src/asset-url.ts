// The one asset URL rule shared by document and deck backgrounds and deck image
// blocks. No I/O, no DOM.

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const STRIPPED_ASCII_WHITESPACE = /[\u0009-\u000d]/;

/** An image/background URL is safe when it is an https URL or a same-origin path
 * (the app serves artifact assets from `/api/...`). A path must start with one
 * "/" not followed by another "/": browsers resolve `//host/x` (and `/\host/x`,
 * hence no backslash anywhere) to another host with the page's own scheme, and
 * they drop tabs and newlines first. Plain spaces stay safe in the quoted CSS
 * `url("...")` string, and a leading space cannot satisfy either accepted
 * prefix. Control characters, double quotes (which end that CSS string),
 * backslashes, and everything else (javascript:, data:, http:) fail closed. */
export function isSafeArtifactAssetUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  if (CONTROL_CHARS.test(value)) return false;
  if (STRIPPED_ASCII_WHITESPACE.test(value)) return false;
  if (value.includes('"')) return false;
  if (value.includes("\\")) return false;
  return value.startsWith("https://") ||
    (value.startsWith("/") && value[1] !== "/");
}

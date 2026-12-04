/**
 * The address a request reached this site on, for links that must be absolute
 * (a link preview's image). Each self-hosted install has its own domain, so it
 * comes from the request: the reverse proxy's X-Forwarded-* headers, which Next
 * fills in from Host when no proxy did. A chain of proxies lists several
 * values; the first is the one the visitor used.
 */
export function requestOrigin(headers: Headers): URL | null {
  const first = (name: string) => headers.get(name)?.split(",")[0]?.trim();
  const host = first("x-forwarded-host") || first("host");
  const protocol = first("x-forwarded-proto") === "http" ? "http" : "https";
  return host && URL.canParse(`${protocol}://${host}`) ? new URL(`${protocol}://${host}`) : null;
}

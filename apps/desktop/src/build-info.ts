declare const __USEAGENT_BUILD_STAMP__: string | undefined;

export function buildStamp(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "dev";
}

export const BUILD_STAMP = buildStamp(
  typeof __USEAGENT_BUILD_STAMP__ === "undefined" ? undefined : __USEAGENT_BUILD_STAMP__,
);

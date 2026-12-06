import release from "../../../internal/app/VERSION" with { type: "text" };

/** Replaced by `bun build --define`; source runs report Go's fallback. */
declare const BOTLAKE_BUILD_ID: string | undefined;

/** The line Go's `botlake --version` prints: sorted keys, trailing newline. */
export function versionLine(): string {
  const buildId = typeof BOTLAKE_BUILD_ID === "string" ? BOTLAKE_BUILD_ID : "development";
  return `${JSON.stringify({ cli_build_id: buildId, cli_version: release.trim(), protocol_version: 1 })}\n`;
}

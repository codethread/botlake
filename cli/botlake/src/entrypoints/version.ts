import release from "../../../internal/app/VERSION" with { type: "text" };

/** Replaced by `bun build --define`; source runs report Go's fallback. */
declare const BOTLAKE_BUILD_ID: string | undefined;

export const cliVersion = release.trim();
export const cliBuildId = typeof BOTLAKE_BUILD_ID === "string" ? BOTLAKE_BUILD_ID : "development";

/** The line Go's `botlake --version` prints: sorted keys, trailing newline. */
export function versionLine(): string {
  return `${JSON.stringify({ cli_build_id: cliBuildId, cli_version: cliVersion, protocol_version: 1 })}\n`;
}

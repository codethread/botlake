// Include prerelease builds of the first Core that revokes streams on drain.
const earlyStreamRevocationSince = "0.8.1-0";

// Bun's ordering accepts truncated and malformed suffixes. Require a complete SemVer.
const version =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

/** Released Core before 0.8.1 needs the relay to close first. Delete this at R2,
 * when the minimum supported Core is 0.8.1 and old callers are retired. */
export function supportsEarlyStreamRevocation(
  coreVersion: string | undefined,
  compare: (left: string, right: string) => number,
): boolean {
  if (coreVersion === undefined || !version.test(coreVersion)) return false;
  try {
    return compare(coreVersion, earlyStreamRevocationSince) >= 0;
  } catch {
    return false;
  }
}

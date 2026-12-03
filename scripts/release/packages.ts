/** The public npm runtime set; scripts/verify-release.ts asserts each entry's manifest and archive. */
export const registry = "https://registry.npmjs.org";

export const publicPackages = [
  { directory: "packages/core", assets: ["src", "README.md", "LICENSE", "NOTICE"] },
  { directory: "packages/native-session", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/agents", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/batteries", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/cron", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/ct-config", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/diary", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/flags", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/identity", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/mail", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/mail-agents", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/mail-identity", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/references", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/work", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/work-agents", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/work-auto-bot", assets: ["src", "README.md", "LICENSE"] },
  {
    directory: "extensions/workflow",
    assets: ["src", "examples", "README.md", "LICENSE"],
  },
] as const;

export function archiveName(name: string, version: string): string {
  return `${name.replace(/^@/u, "").replaceAll("/", "-")}-${version}.tgz`;
}

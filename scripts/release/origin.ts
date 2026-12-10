/**
 * What origin says has been released, and the pushes that change it. Origin is the only record:
 * a tag names a release, and refs/closed/TAG says nobody needs to look at that release again.
 */
import { git, progress, run, Stop, succeeds, tail } from "./shell.ts";

export interface Origin {
  repo: string;
  /** The commit origin/main named when this was read. */
  main: string;
  /** Every main, dist-plugins, tag and closed ref, read in one request. */
  refs: ReadonlyMap<string, string>;
}

export interface Release {
  tag: string;
  version: string;
  /** The tag object, or the commit for a lightweight tag. */
  object: string;
  /** The commit the tag names. */
  commit: string;
}

/** A complete release, held locally until publish() pushes all of it or none of it. */
export interface Prepared {
  /** SOURCE:DESTINATION branch updates that go out with the tag. */
  branches: string[];
  /** The commit to tag. */
  commit: string;
  /** The tag message. */
  message: string;
}

export interface Target {
  name: string;
  tagPrefix: string;
  /** Paths on main whose changes reach this target's users. */
  ships: string[];
  /** The main commit a release was built from. */
  sourceOf: (repo: string, release: Release) => string;
  /** What must land on main before this target can be released, or null. */
  missing?: (origin: Origin) => string | null;
  /** Commit VERSION in a private worktree of origin/main and check it; nothing leaves this machine. */
  prepare: (tree: string, version: string, origin: Origin) => Promise<Prepared>;
  /** Wait until users can get a pushed release, then check that they get what its tag names. */
  verify: (repo: string, release: Release) => Promise<void>;
}

export function observe(repo: string): Origin {
  const listed = git(
    [
      "ls-remote",
      "origin",
      "refs/heads/main",
      "refs/heads/dist-plugins",
      "refs/tags/*",
      "refs/closed/*",
    ],
    repo,
  );
  const refs = new Map(
    listed.split("\n").map((line) => {
      const [object = "", ref = ""] = line.split("\t");
      return [ref, object] as const;
    }),
  );
  const main = refs.get("refs/heads/main");
  if (main === undefined) throw new Stop("origin has no main branch");
  fetchObjects(repo, main);
  return { repo, main, refs };
}

export function latest(origin: Origin, prefix: string): Release {
  const start = `refs/tags/${prefix}`;
  const [version] = [...origin.refs.keys()]
    .filter((ref) => ref.startsWith(start))
    .map((ref) => ref.slice(start.length))
    .filter((item) => /^\d+\.\d+\.\d+$/u.test(item))
    .toSorted((left, right) => Bun.semver.order(right, left));
  const object = origin.refs.get(`${start}${version}`);
  if (version === undefined || object === undefined)
    throw new Stop(`origin has no ${prefix}X.Y.Z tag to release from`);
  fetchObjects(origin.repo, object);
  return {
    tag: `${prefix}${version}`,
    version,
    object,
    commit: origin.refs.get(`${start}${version}^{}`) ?? object,
  };
}

export function isClosed(origin: Origin, release: Release): boolean {
  return origin.refs.has(closedRef(release));
}

/** Commits on origin/main since a release that touch what its target ships, newest first. */
export function changesSince(origin: Origin, target: Target, release: Release): string[] {
  const source = target.sourceOf(origin.repo, release);
  return git(
    ["log", "--format=%h %s", `${source}..${origin.main}`, "--", ...target.ships],
    origin.repo,
  )
    .split("\n")
    .filter((line) => line !== "" && !/^\S+ chore\(\w+\): (?:release|open) \w+ \d/u.test(line));
}

/** Push a whole release or nothing. No push is forced, so a moved main or an existing tag refuses it. */
export function publish(
  origin: Origin,
  target: Target,
  version: string,
  prepared: Prepared,
): Release {
  const tag = `${target.tagPrefix}${version}`;
  const tagger = git(["var", "GIT_COMMITTER_IDENT"], origin.repo);
  // Written as an object, not a local tag, so a refused push leaves nothing to collide with.
  const object = git(
    ["mktag"],
    origin.repo,
    `object ${prepared.commit}\ntype commit\ntag ${tag}\ntagger ${tagger}\n\n${prepared.message}\n`,
  );
  progress(`Push ${tag}`);
  const child = Bun.spawnSync(
    push("--atomic", "origin", ...prepared.branches, `${object}:refs/tags/${tag}`),
    { cwd: origin.repo, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  // A dropped connection can hide a push that landed, so origin decides what happened.
  if (child.exitCode !== 0) {
    const now = observe(origin.repo);
    if (now.refs.get(`refs/tags/${tag}`) !== object)
      throw new Stop(
        now.main === origin.main
          ? `origin refused ${tag}, and nothing was released:\n${tail(child.stderr.toString())}`
          : `origin/main moved during the checks, and nothing was released. Rerun to release from the new main.`,
      );
  }
  return { tag, version, object, commit: prepared.commit };
}

/** Push a commit onto main; refused if main moved since it was made. */
export function pushMain(repo: string, commit: string): void {
  run(push("origin", `${commit}:refs/heads/main`), repo);
}

export function close(repo: string, release: Release): void {
  run(push("origin", `${release.commit}:${closedRef(release)}`), repo);
}

/** The command for giving up on a release whose tagged code is wrong. */
export function closeCommand(release: Release): string {
  return `git push origin ${release.commit}:${closedRef(release)}`;
}

/** Fetch objects without touching tracking refs, tags or a checkout. */
export function fetchObjects(repo: string, ...objects: string[]): void {
  if (objects.every((object) => succeeds(["cat-file", "-e", object], repo))) return;
  git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", ...objects], repo);
}

// Hooks repeat checks the release already ran, and push.followTags could push an unrelated npm-v tag.
function push(...args: string[]): string[] {
  return ["git", "push", "--quiet", "--no-verify", "--no-follow-tags", ...args];
}

function closedRef(release: Release): string {
  return `refs/closed/${release.tag}`;
}

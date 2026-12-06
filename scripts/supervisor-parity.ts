/**
 * Replay the Go oracle on a NEW blackbox fixture per category (separate homes, databases and
 * process ledgers). Build/install prerequisites are identical to tests/blackbox. From repo root:
 *
 *   TMPDIR=/tmp/claude bun scripts/supervisor-parity.ts [wire|lifecycle|cli|custody]
 *   BOTLAKE_SUPERVISOR=bun BOTLAKE_ADMIN=go ...      # independent candidate selectors
 *   ... scripts/supervisor-parity.ts --capture [category]   # explicitly regenerate Go evidence
 *
 * Use the repository CPU queue for full runs. At the Bun admin checkpoint, CLI replay names and
 * omits only the deferred bin and eval executions; Go replay still requires every row. With no
 * selectors the replay is strictly Go/Go: no divergence rules can excuse an unstable capture.
 * In each vectors/<category>/go.json, row
 * order is scenario order; strings are UTF-8 transcripts (not parsed JS numbers). Large padded
 * requests store a byte recipe rather than megabytes of spaces. @parity: labels identify the
 * fixture root, reference build ID and first-seen transient identities, scoped to one fixture.
 * Positive PIDs become positive ordinals (still JSON numbers); zero/null/omitted stay distinct.
 * A successful close is peer EOF; missing terminal frames are not synthesized. Command traces
 * keep descriptors, signal and exit status distinct. Never pipe this through jq before comparing.
 *
 * Rules address one category/case and observation field (JSON Pointer). A member path inside a
 * raw frame permits differences only INSIDE that value's span. Transition rules permit a single
 * Go -> Bun scalar change. A reserved entry documents a case for later work; it cannot exempt
 * any observed difference. Activate its field rule explicitly when adding that scenario.
 */
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import { selectedPairing } from "../tests/blackbox/fixtures/executables.ts";
import { source, system } from "../tests/blackbox/fixtures/system.ts";
import { allowlist, differences } from "./parity/compare.ts";
import { deferredCliCases, scenarios } from "./parity/scenarios.ts";
import { Trace, tape } from "./parity/trace.ts";

const categories = z.enum(["wire", "lifecycle", "cli", "custody"]);
const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { capture: { type: "boolean" } },
  allowPositionals: true,
});
if (positionals.length > 1)
  throw new Error("Expected at most one category: wire|lifecycle|cli|custody");
const selected = positionals.length === 0 ? categories.options : [categories.parse(positionals[0])];
const pairing = selectedPairing();
const { supervisor, admin } = pairing;
if (values.capture === true && (supervisor !== "go" || admin !== "go"))
  throw new Error("Only Go/Go may update the oracle");
// Give the fixture one path spelling on Darwin too (/tmp is a symlink). Its BL_HOME is private.
process.env["TMPDIR"] = await realpath(tmpdir());
const root = join(source, "cli/botlake");
const inventory = allowlist.parse(await Bun.file(join(root, "parity/divergences.json")).json());
const rules = inventory.filter(
  (rule) => rule.reserved !== true && (rule.component === "admin" ? admin : supervisor) === "bun",
);
const problems: string[] = [];
for (const category of selected) {
  const file = join(root, "test/vectors", category, "go.json");
  const deferred = category === "cli" && admin === "bun" ? deferredCliCases : undefined;
  const host = await system(pairing);
  let trace: Trace;
  try {
    const go = Bun.spawnSync([join(dirname(host.supervisorBin), "botlake"), "--version"], {
      env: host.env,
      cwd: host.dir,
    });
    if (!go.success) throw new Error(`Go --version failed: ${go.stderr.toString()}`);
    const version = z
      .object({ cli_build_id: z.string().min(1) })
      .parse(JSON.parse(go.stdout.toString()));
    trace = new Trace(host.dir, version.cli_build_id);
    if (category === "cli") await scenarios.cli(host, trace, deferred);
    else await scenarios[category](host, trace);
  } finally {
    await host.close();
  }
  if (trace.records.length === 0) throw new Error(`No records collected for ${category}`);
  const cases = new Set(trace.records.map((row) => `${category}/${row.case}`));
  for (const rule of inventory.filter((r) => r.case.startsWith(category + "/"))) {
    if (cases.has(rule.case) === (rule.reserved === true))
      throw new Error(`Stale case or reservation in divergences.json: ${rule.case}`);
  }
  if (values.capture === true) {
    await Bun.write(file, JSON.stringify(trace.records, null, 2) + "\n");
    // Keep regenerated, otherwise identical evidence clean under the repository formatter.
    const format = Bun.spawnSync([join(source, "node_modules/.bin/oxfmt"), "--write", file], {
      cwd: source,
    });
    if (!format.success) throw new Error(`Could not format ${file}: ${format.stderr.toString()}`);
  } else {
    const expected = tape.parse(await Bun.file(file).json());
    if (deferred !== undefined) {
      const known = new Set(expected.map((row) => row.case));
      const unknown = [...deferred].filter((name) => !known.has(name));
      if (unknown.length > 0) throw new Error(`Unknown deferred CLI cases: ${unknown.join(", ")}`);
      console.log(`Deferred CLI execution cases (${deferred.size}): ${[...deferred].join(", ")}`);
    }
    problems.push(
      ...differences(
        category,
        expected.filter((row) => deferred?.has(row.case) !== true),
        trace.records,
        rules,
      ),
    );
  }
  console.log(
    `${supervisor}/${admin} ${category}: ${trace.records.length} cases ${values.capture === true ? "captured" : "compared"}`,
  );
}
if (problems.length > 0)
  throw new Error(`Unexpected parity differences (${problems.length}):\n${problems.join("\n")}`);

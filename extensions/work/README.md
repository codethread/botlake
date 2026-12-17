# @botlake/extension-work

Explicitly select Identity and Work. Imports are inert; `work()` returns a typed runtime binding whose `instance(ctx)` resolves the configured `WorkStore` for consuming extensions. Internal/local synchronous graph operations also remain available through `workStore(ctx)`.

Import `brief` from `@botlake/extension-work` for reusable work-tracking guidance to compose with Core's `brief` in agent prompts.

```sh
bl prime work
bl work create "Delivery context" --kind group --resource worktree=/path/to/worktree
bl work create "Compare engines" --purpose exploration --parent GROUP --description "Answer with evidence"
bl work create "Add the endpoint" --purpose implementation --parent GROUP --criterion "Contract tests pass"
bl work list --view available
bl work show TASK --show-description --show-context --show-criteria
bl work claim TASK
bl work update TASK --findings "Answer and supporting references"   # explorations
bl work close TASK
bl work abandon GROUP --reason "Scope is no longer appropriate"
```

Tasks are actionable leaves. Groups supply shared context and may contain groups/tasks, with one contextual parent per item. Group closure requires every contained task, including nested tasks, to be closed. Only tasks can be assigned. Groups can remain open after their tasks close; closure is explicit.

`work abandon ID --reason TEXT` is terminal withdrawal, not successful completion. It retains completed descendants unchanged, closes only outstanding contained tasks/groups, dismisses contained open gates, releases current assignments and records the actor and reason in history. It does not follow prerequisite or reference links. Workflow cooperates through Work's public abandonment seam, so the same command accepts a workflow run or authored visit and prevents pending publication before closing outstanding authored Work. Repeating abandonment with the original reason is idempotent and retains its original attribution; conflicting reasons fail. Abandoned work cannot reopen: create follow-on work instead. `workflow abandon` is an alias for workflow-oriented discovery.

## Purposes

Every new task states its intended result:

| Purpose | Use it to | Its own facts |
| --- | --- | --- |
| `exploration` | Resolve uncertainty: debugging, spikes, prototypes, comparisons | Findings |
| `implementation` | Carry out a change: code, merges, releases, operations | Criteria, current delivery, acceptance |
| `review` | Assess an implementation or exploration | Subject, verdict and its rationale |

Purpose, delivery, verdict, acceptance, readiness and closure are separate facts, and Work never infers one from another. `close` reports the acceptance or assessment status it leaves behind. Implementations can close before delivery or acceptance. Reviews require a verdict to close. You can still record results after closure. Reopen a task for scope edits.

`update ID --purpose` corrects a purpose on open work. It keeps every criterion: an exploration or review shows them as `historicalCriteria`, and open ones must still be resolved before closure. A recorded delivery, decision or verdict must first be returned to `pending`, and findings cleared with `--findings ""`.

### Resources

A resource is a named location on a task or group. Use `worktree`, `branch`, `pr`, `plan` or `document` where they fit; other and repeated names are allowed. Targets are URLs, local paths or repository-qualified branches such as `owner/repo:feature`. A resource implies neither ownership nor permission to delete what it names.

```sh
bl work resource add TASK branch owner/repo:feature
bl work resource update TASK RESOURCE --target owner/repo:renamed
bl work list --resource owner/repo:feature --show-resources
```

Members inherit their groups' resources. `show` and `--show-resources` list own resources first, then the nearest group's outwards, each with the `source` item that records it. `list --resource TEXT` matches inherited resources; `--search` matches only where they are recorded. These are separate from `work link`, which relates work items to each other.

### Icebox

Icebox takes work out of focus without closing it.

```sh
bl work icebox GROUP                       # hide the group and everything in it
bl work icebox TASK --thaw                 # restore one item
bl work list --include-iced --state all    # reveal
```

A request sets `iced` on the target and every task and nested group it currently contains, open and closed, in one transaction, and returns how many records `changed`. No history of earlier values is kept. Work added or moved later keeps its own value, any member can thaw alone, and repeating a request reapplies it to the current members. Gates and remote references are never marked and cannot be targets.

`list` (including queues and search), `tree` and `graph` hide iced work unless `--include-iced` is given. An explicit `tree` or `graph` root still appears, `tree` keeps iced ancestors of visible work as context, and links to hidden nodes count in `omittedLinks`. `show`, `dependencies`, `diagnose` and relationship summaries hide nothing; they report `iced`. Lifecycle, readiness, blockers, assignments, links, gates and running agents do not change.

### Repositories

A lake can require every task to name the repositories it belongs to, from a fixed list of keys in its configuration:

```ts
import { work } from "@botlake/extension-work";

export default work({ repos: ["botlake", "hub", "rako"] });
```

Keys must be distinct and not blank. Work matches them exactly as written, with no trimming, case folding or prefix matching. Without `repos`, nothing changes: `--repo` isn't offered and items have no `repos` field.

```sh
bl about work                                         # lists the configured keys
bl work create "Add the endpoint" --purpose implementation --repo botlake
bl work create "Review the endpoint" --purpose review --subject TASK --repo botlake --repo hub
bl work update TASK --repo hub                        # replaces the whole set
bl work list --repo botlake --repo hub --state all    # any of them
bl work tree --repo hub
```

- **Tasks** of every purpose need at least one key when they are created. Nothing comes from a parent group or a review's subject. Work sorts the keys and drops duplicates.
- **`update --repo`** replaces the whole set. It also works on a closed task, to correct its record; the task stays closed.
- **Groups** show the union of every task they contain, at any depth, open or closed, and `[]` when they contain no tasks. You can't set a group's repositories.
- **Gates and remote references** have no repositories and never match a filter.
- **Filters** on `list`, `tree` and `graph` take configured keys and match an item that has any of them, so a group matches through the tasks it contains. Filtering happens before paging, and each item appears once. An explicit `tree` or `graph` root stays visible even when it doesn't match, as with `--state`. `--lean` keeps `repos`.

Every task already in the lake, closed ones included, must hold a valid set before you turn this on or remove a key. Otherwise the lake refuses to start and names a task that doesn't comply. Work never fills in or guesses the missing sets, and you can't fix them with `bl work update` while the lake won't start. Before you add `repos`:

1. Prepare updates to scripts, agent prompts and [Workflow](../workflow/README.md) definitions so they pass explicit keys. Don't deploy those changes to an unconfigured lake: it refuses repository input.
2. Let every pending Workflow publication finish. A task still waiting to be published has no keys, and Work refuses to create it once repositories are on.
3. Stop the lake and back up its database. Attribute every task from evidence, then confirm that each one stores a nonempty, sorted, duplicate-free array of configured keys in `work/repos` and that no other node has that attribute.
4. Deploy the producer updates together with `repos`, then start the lake.

[ADR 12](../../docs/engdocs/adr/0012-task-repositories.md) explains why repositories aren't resources or groups.

### Delivery, review and acceptance

```sh
bl work deliver change TASK --resource branch --base SHA --head SHA
bl work create "Review the endpoint" --purpose review --subject TASK --dependent TASK
bl work release TASK --assignment-id TOKEN --reason "Waiting for review"

bl work show REVIEW --show-description --show-criteria      # includes the subject's facts
bl work assess REVIEW changes-needed --rationale "Why"      # or approve, cannot-assess
bl work close REVIEW

bl work show TASK                                            # reviews lists each verdict
bl work decide accept TASK --rationale "Findings resolved" --review REVIEW
bl work deliver snapshot TASK --resource branch --commit LANDED_SHA
```

`deliver` records one current delivery against a resource: a `change` (base and head commits), `snapshot` (one commit), `version`, or `unversioned`, whose resource is its evidence. Recording another replaces it; there is no ledger, and a SHA does not preserve its Git objects. A resource cannot be removed while a delivery refers to it.

A review reads its subject live and copies nothing. Being a subject does not affect readiness: `--dependent TASK` makes the implementation wait for the review. Never make the review wait for the implementation to close. If a decision cites a review, revise that decision before changing the review’s subject or purpose. The subject must be a local task; use a `references` link for work in another lake.

This handoff is a convention, not a guard. Before closing a review, record a verdict with `work assess`. A negative or inconclusive verdict completes the review, so a ready implementation may still need rework. Reopen a closed review before resetting its verdict to pending. Read the verdicts first. On rework, record the new delivery, return acceptance to `pending` if it was decided, and reopen the review (its dependency still applies) or create another. Work does not detect that a verdict predates a delivery.

### People

`created` gives the creation time and creator. `participants` lists everyone recorded on the item with their roles, including assignees who have since released it. `kind: "identity"` carries the [Identity](../identity/README.md) node ID; other names stay `named`. Roles are history, not current responsibility. `--show-history` has every assignment episode.

### Migrating earlier work

The first activation adds the missing facts in place, in one transaction. It inserts only absent attributes, so existing values, revisions and update times do not change.

- Old tasks have purpose `not-recorded` and keep their criteria. `work list --purpose not-recorded --state all` finds them.
- Their creators are `not-recorded`: no earlier record names one.
- `update ID --purpose PURPOSE` classifies one, open or closed. Its delivery, acceptance or assessment is then `not-recorded`, not `pending`.

## Gates

A gate is a Work prerequisite whose named probe checks a machine-verifiable condition. Work requires Identity; select Work with `work()` and configure probes in trusted lake TypeScript, never in graph data. Imports are inert. A gate stores the probe name, validated parameters and the policy copied when the gate is created.

```ts
import { existsSync } from "node:fs";

import { defineProbe, work } from "@botlake/extension-work";
import { z } from "zod";

export default work({
  probes: [
    defineProbe({
      name: "file-exists",
      description: "Wait until a local file exists",
      params: z.object({ path: z.string().min(1) }),
      policy: { everyMs: 30_000, maxAttempts: 5, timeoutMs: 2_000 },
      async run({ path }) {
        return existsSync(path)
          ? { outcome: "passed", message: `Found ${path}` }
          : { outcome: "failed", message: `Waiting for ${path}` };
      },
    }),
  ],
});
```

`params` is a Zod schema. `run` receives parsed parameters and `{ signal, gate }`; honour the abort signal when calling APIs that support it. Return `passed` when the condition holds or `failed` when it does not yet hold. A throw, timeout, unknown probe or invalid verdict is recorded as an errored attempt. The policy sets `everyMs` (delay between attempts), `maxAttempts` (attempts in one round) and `timeoutMs` (per-attempt timeout).

```sh
bl gate probes
bl gate create "VPN reaches GitLab" --probe vpn-ready --param host=gitlab.example --dependent TASK
bl gate retry GATE --reason "VPN configuration fixed"
bl gate clear GATE --reason "Verified by another check"
bl gate clear GATE --dismiss --reason "Condition is no longer required"
bl work show GATE
bl work diagnose TASK
```

`probes` lists configured probe names, descriptions, parameter schemas and policies. `create` validates the probe and parameters, creates the gate, links every `--dependent` task to it and schedules evaluation. Repeat `--param K=V` and `--dependent TASK` as needed; parameters are JSON-coerced when possible. `--parent GROUP` places the gate in context. `bl work show GATE` and `bl work diagnose TASK` expose the probe, status, last result and schedule. A dependent waits while the gate is open and becomes ready when it closes.

| Status      | Work state | Meaning                                                         |
| ----------- | ---------- | --------------------------------------------------------------- |
| `pending`   | open       | An attempt is due now.                                          |
| `waiting`   | open       | An attempt failed or errored; the next retry is scheduled.      |
| `exhausted` | open       | The round spent its attempt budget; retry, clear or dismiss it. |
| `cleared`   | closed     | The probe passed or an actor confirmed the condition.           |
| `dismissed` | closed     | An actor declared the condition no longer required.             |

Gate status describes evaluation progress but never determines readiness: readiness depends only on the gate's open or closed Work state. `retry` starts a fresh attempt round for any open gate. `clear` closes an open gate as satisfied by the caller; `clear --dismiss` closes it as no longer required. Closed gates are terminal. Gates do not appear in task queues. Use gate commands for their lifecycle, or `work abandon` to withdraw a gate or its containing scope; other Work mutation commands reject gates.

TypeScript consumers use `gateService(ctx).create(...)` for ordinary creation. To compose atomic graph publication, `await gateService(ctx).prepare(input)` resolves the trusted probe and validates parameters without writing; its returned synchronous creator accepts `{ parent?, dependents? }` and joins a surrounding `graph.atomic`. Evaluation scheduling follows that transaction's commit.

Evaluation uses durable Core wakes. Restarting a lake restores missing wakes for pending and waiting gates; closing a gate cancels its wake. Duplicate or late attempts are ignored after Work refuses them as stale or closed.

## Relationships

`node-model.ts` declares `workAttributes`, `workRelations` and stored-value schemas, available from the package's public exports. Task/group facts use native `work/*` attributes; criteria, assignments and recovery history are JSON arrays. Generic queries can select fields such as `q.attr("work/priority")`; mutations still require Work operations.

`parent-of` is contextual containment; `depends-on` is readiness; `references` is a non-contextual connection; `work/reviews` joins a review to its subject and is written only by Work. Group prerequisites do not propagate to members.

```mermaid
flowchart LR
  ParentGroup["Group"] -- "parent-of" --> ChildGroup["Nested group"]
  ParentGroup -- "parent-of" --> TaskNode["Task"]
  TaskNode -- "depends-on" --> Prerequisite["Prerequisite task, group or gate"]
  TaskNode -- references --> Related["Related task, group or gate"]
  ReviewNode["Review"] -- "work/reviews" --> TaskNode
```

`link FROM TO --relation depends-on` adds a direct prerequisite task, group or gate. An open item is ready when all its direct prerequisites are closed. Containment and references do not create prerequisites; a group prerequisite does not silently become a prerequisite of its members. Closing work neither asserts success nor completes dependents. `references` retains useful non-contextual connections without adding inherited instructions.

Select one shared [References library](../references/README.md) explicitly in both lakes, configured with `workReferenceProjections`, and pass that binding to `work({ references })`. The selectors and imports are inert. For module-based configuration, export the binding from a selected `references.ts` module and import it into the selected Work module. Local-only Work needs no configuration.

`link FROM TO --to-workspace LAKE` imports TO from its owner and creates the local relationship. It returns the local endpoint ID and source provenance; neither descriptions nor histories are copied. `unlink` accepts the same endpoint/workspace pair without fetching owner state, or the returned local ID when the owner is unavailable. Local references remain after unlinking because other relationships may use them. A failed link after import reports the retained reference in error details.

The default `list` includes linked remote summaries, even when their originating local work is closed. Multiple links to one remote endpoint produce one row; unlinking its last Work relationship removes that row. State and source-kind filters apply to observations, and search matches their titles. Assignment, audience, origin and parent filters require locally owned facts; queue views (`ready`, `available`, `assigned`, `waiting`, `human`) stay local-only. `show REFERENCE_ID` returns its observed summary and owner; open the owning workspace for full detail or mutations.

A reference can be a prerequisite or non-contextual target, never an assignable task or contextual parent. Only source-verified `work/task`, `work/group` and `work/gate` observations can satisfy prerequisites, and they must be current and closed. Stale, missing or replaced-source observations leave dependents waiting. Agent lifecycle states do not substitute for Work completion.

Work links record their accepted projection kinds on the dependency edge. Generic edge writes must preserve the exact Work constraint; use `work link` to supply it automatically. Losing the source classification blocks both Work queues and generic readiness used for targeted agent launch, even when the last observed node state is closed.

```sh
bl work link LOCAL_TASK REMOTE_TASK --to-workspace OTHER_LAKE --relation depends-on
bl work diagnose LOCAL_TASK
bl work unlink LOCAL_TASK LOCAL_REFERENCE_ID --relation depends-on
```

TypeScript consumers use `workLinks(ctx, references.get(ctx)).link({ from, to, toWorkspace, relation }, signal)` and `.unlink(...)`; local synchronous graph operations remain available through `workStore(ctx)`.

`diagnose ID` follows recorded prerequisite edges through live owners, with defaults of eight lakes, 1,000 nodes and 5,000 edges; `--max-lakes`, `--max-nodes` and `--max-edges` set explicit bounds. It returns one representative path per cyclic component, unavailable owners, reached limits and `complete`. Cycles can include closed historical work and do not establish current blockedness; an incomplete result does not establish the absence of cycles. `dependencies ID --limit 20 --offset 0` exposes bounded direct owner addresses with `nextOffset`; fetch that owner for current facts. Briefs and histories are omitted. These reads are observations, not a shared snapshot. Local cycle checks still cannot reject every cycle spanning multiple lakes, and a remote source can change after a dependent is claimed.

Defaults are AFK, planned, P2. P0 is immediate attention; P1–P4 decrease in urgency. `list --view human --assignee PERSON` shows ready HITL work routed to that person; filter `--origin planned|unplanned` for planned handoffs or interruptions. `available` excludes HITL, assigned and waiting work. `assigned` and `waiting` overlap. Assignment is responsibility, not proof of execution. Human assignments never expire automatically.

Tasks can record how hard and how big they are, and what already exists to copy. All three are optional with no default; unset means nobody has assessed the task, which differs from low, small or an empty list.

| Field | Values | Meaning |
| --- | --- | --- |
| `--complexity` | `low`, `medium`, `high` | How hard the problem is for the agent doing it, after counting what it can copy. A cancellable async queue is high from scratch and low when a library or this repo already provides most of it. |
| `--scale` | `small`, `medium`, `large` | How much there is to do, regardless of difficulty. |
| `--precedent` | repeatable `path` or `path:line` | What to copy: from the task's git root, or absolute for a file in another repo such as a vendored library. `--no-precedent` records that someone looked and found nothing. Entries must be non-blank, unique and must not start with `-` (the parser would take a mistyped flag as a path; write `./--name` for a file really called that). Paths are not checked, since a task may concern another repo or a branch. |

Set them on `create` or `update`; updating `--precedent` replaces the whole list. `update ID --clear complexity --clear scale --clear precedent` returns fields to unassessed. `clear` needs at least one field. `show` reports unset fields as null and is the only place the precedent paths appear; `list`, `tree` and `graph` omit unset fields and report precedent as `precedentCount`, which is 0 when someone looked and found nothing. `list --complexity high --scale small` filters by either, including closed work with `--state all`; unassessed tasks never match. Groups and gates refuse these fields.

Criteria are optional and belong to implementations. `criterion add TASK CONDITION` appends an immutable condition. `criterion resolve TASK CRITERION TEXT` records an assessment, including unmet or no longer required. Every added condition must be resolved before task closure; readiness is not a universal closure guard.

`reopen ID --reason TEXT` is recovery, not new scope. It retains previous criterion resolutions and closure history. Reopen closed containing groups first. Use `criterion correct` to append a corrected assessment or `criterion reopen` to restore an open condition explicitly. Neither operation erases the original condition or prior assessments. Corrections may annotate closed work; reopening a condition requires an open task. Completed scope normally becomes new work.

Claim defaults its assignee to the normalized invocation caller; explicit `--assignee` and `--by` remain independent. `release TASK --assignment-id TOKEN --reason TEXT` changes only the matching current assignment. Stale releases return `released: false`. Closure releases its assignment and preserves history. Optional [Work Agents](../work-agents/README.md) binds assignment tokens to managed agent liveness.

`show` returns lifecycle, assignment, results and readiness with counts for finding lines, criteria, ancestors and relationships. Use `--show-findings` for an exploration's findings, `--show-criteria` for current assessments, and `--show-history` for assignment, criterion, closure, abandonment and recovery history. History `notes` are read-only text from before findings, never evidence of a decision: a task's retained text (`source: "work"`), then note nodes attached to the record, oldest first (`source: "graph"`). `--show-description` includes the local brief; combine it with `--show-context` to include ancestor briefs. `--show-gate-config` includes gate parameters and retry policy.

`prerequisites`, `references`, `resources`, `reviews`, `participants` and `members.items` share `--offset` and `--limit` (20 per collection by default, maximum 100). Continue at the top-level `nextOffset` until null, even if one collection is already empty. `members.nextOffset` refers only to members. Pages are not snapshots. `list --search TEXT` searches titles, descriptions, findings, retained notes and own resources. With `--view all` it includes closed work unless `--state` narrows it; queue views remain open-only. Lists omit briefs and findings.

## Modelling work

Work stays small on purpose. Use the existing pieces before adding a field, type or status:

| Need | Use |
| --- | --- |
| Epic, spike, bug or release types | A group for shared context, or the purpose that matches the intended result with the method in its description. |
| A specialist review | Another review of the same subject, with its focus in the description. |
| An owner for a whole group | A coordination or synthesis task whose prerequisites are the work it joins. |
| A blocked flag or reason | A prerequisite task with its own brief, assignee and priority, or a gate when a probe can check the condition. Several tasks can wait on one prerequisite. |
| A person for one step | A focused HITL prerequisite assigned to that person. Keep the delivery task AFK. |
| A person's approval before an action such as merge | A HITL task at that boundary; acceptance records the decision but blocks nothing. It must not stop implementation, pull-request preparation or an honest review beforehand. |
| A checkpoint across groups | A task that depends on the named delivery tasks, or on explicit closure of those groups. |
| A task that grew too large | A group with new leaf tasks. Keep the original task and resolve its criteria explicitly; they do not move onto the group. |
| A dependency that requires success | Nothing. The dependent reads the prerequisite's results, then continues, reopens work, creates follow-on work or stops with an explanation. |
| A close reason or acknowledgement state | Findings, criterion resolutions, delivery or an abandonment reason. Acknowledgement does not settle a need; close the task that does. |

Audience is participation mode, not an approval verdict. Origin records how work arose, not when it was created: a review created at the last minute is still planned. Priority is independent of both, and of complexity and scale.

## Tree and graph

```sh
bl work tree                         # Group/task containment forest
bl work tree GROUP --state all -sd -ss
bl work graph TASK                   # Transitive prerequisites
bl work graph TASK --direction dependents
bl work graph --lean --format json   # All open dependency components
```

`tree [ID]` follows only `parent-of`; `graph [ID]` follows only `depends-on`. Without ID they include all matching work. Graph direction defaults to `prerequisites`; an explicit `--direction prerequisites|dependents` requires ID. Stored dependency edges always point from dependent to prerequisite, regardless of traversal.

Output defaults to a static text outline on a terminal and JSON otherwise. `--format text|json` overrides detection; global `bl --json` forces JSON. Both formats default to summaries. `--show-description` (`-sd`) and `--show-criteria` (`-ss`) expand local briefs and criterion assessments. `--lean` overrides expansions and keeps only `id`, `title`, `state` per node, preserving edges and topology metadata.

Remote endpoints retain reference identity and observation status even in lean graph output. Trees contain locally owned tasks, groups and gates. Local Work queues contain only tasks.

`--state open|closed|all` defaults to `open`. An explicit root stays visible. Trees retain required nonmatching ancestors as context; graphs never bridge hidden nodes with invented edges. `omittedLinks` counts scoped links crossing the state filter. Readiness always considers actual prerequisites. JSON stores nodes once with typed edges, entry roots and component membership; text marks repeated branches as shown above.

[Workflow](../workflow/README.md) publishes this same task, group and gate model. Only explicit authored workflow actions advance execution; ordinary Work closure never does. No agents launch automatically.

Verify Work against disposable SQLite lakes with `bun scripts/work-smoke.ts`, `bun scripts/work-topology-smoke.ts` and `bun scripts/work-gates-smoke.ts`.

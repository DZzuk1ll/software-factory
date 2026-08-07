# P4 Whole-Branch Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:test-driven-development for every behavior change, superpowers:systematic-debugging for unexpected failures, and superpowers:verification-before-completion before any completion claim.

**Goal:** Close the three real P4 whole-branch review findings by proving valid engineering-memory confirmation, exact parent/child Manifest deltas, and strictly ordered checkpoint-to-child creation, then regenerate trustworthy P4 evidence on the corrected foundation.

**Architecture:** Keep the existing append-only SQLite model and add only three narrow boundaries. A shared pure Manifest-delta validator is called by both the transactional store and the read-only audit. Engineering-memory confirmation validation is factored around an event lookup so the live store and offline snapshot apply the same rule. Run creation and offline audit both compare the child confirmation time with the persisted parent run and exact checkpoint event. The harness creates a separate empty-memory bootstrap run solely to persist the confirmation for the legal V1 memory; it is not part of the R1 lineage.

**Tech Stack:** Strict TypeScript/ESM, Zod 4, Node 26 `node:sqlite`, Vitest 4, `@sssf/prototype-kit`, pnpm 11.

## Global Constraints

- Work only in `/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4` on `stage0/p4-run-lineage`; do not create another worktree or touch `main`/integration.
- Base the repair on design commit `af2f685bf00aecc9c0c4e29064315947d5c81270` and corrected foundation `9b3a4c6ef701af35a0536e10ee2a5728c64988ff` already merged as `8f3c9511e7bfd199a7695c7d9669427da8927264`.
- Do not modify `packages/prototype-kit`, `tooling/quality`, or `tooling/prototypes`.
- Prefix every shell command with `TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0`; never rewrite `HOME`.
- Keep all SQLite files, temporary files, raw evidence, and process state within this worktree. All owned process/file prefixes remain `sssf-stage0-p4-*`.
- Do not use `any`, `as any`, or `@ts-ignore`. Do not add dependencies, UI, or a general-purpose framework.
- Do not run aggregate `pnpm prototypes:verify` on this isolated branch. Validate P4's report directly against the public EvidenceReport schema and its artifact hashes.
- Use one implementation owner for this interdependent repair. After implementation, use separate requirements and quality reviewers; implementers may not approve their own work.

---

### Task 1: Enforce confirmed engineering memory at every Manifest boundary

**Files:**

- Modify: `prototypes/p4-run-lineage/src/version-service.ts`
- Modify: `prototypes/p4-run-lineage/src/store.ts`
- Modify: `prototypes/p4-run-lineage/src/audit.ts`
- Modify: `prototypes/p4-run-lineage/src/schema.ts`
- Test: `prototypes/p4-run-lineage/src/store.test.ts`
- Test: `prototypes/p4-run-lineage/src/harness.test.ts`
- Modify: `prototypes/p4-run-lineage/src/harness.ts`

**Step 1: Write RED tests for the storage boundary**

In `store.test.ts`, first replace generic helper fixtures only where necessary to make unrelated tests legal. Add a fixture that:

1. creates non-memory V1 versions with their existing content-addressed APIs;
2. appends an empty-`engineeringMemory` bootstrap Manifest and bootstrap run in the same project;
3. appends one `engineering-memory-confirmed` event whose row, body, event timestamp, actor, and approved memory payload agree;
4. publishes or appends a V1 `engineering-memory` body with `domain: "engineering-integration"`, `status: "design-approved"`, non-empty `subject`/`decision`, and the confirmation event ID;
5. returns that ref for normal Manifest tests.

Add focused tests proving:

- `appendManifest()` rejects the pre-fix generic `{ fact: "Use pnpm" }` memory even if the raw version row exists;
- `appendManifest()` rejects a structured memory whose confirmation event is missing, wrong type, wrong run/Manifest binding, or has mismatched payload/timestamp;
- the legal bootstrap-confirmed memory can be bound by M1, while the bootstrap run is not R1's lineage parent;
- rejection leaves no newly persisted Manifest.

Run RED:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- store.test.ts --reporter=verbose
```

Expected: at least one new test fails because `#validateManifestReferences()` currently checks only ID/kind.

**Step 2: Factor a lookup-based confirmation validator and make Store use it**

In `version-service.ts`:

- export a narrow event lookup type/function accepted by a new shared engineering-memory confirmation validator;
- parse the complete `EngineeringMemoryBodySchema` and referenced event;
- require the event to exist, be `engineering-memory-confirmed`, have a valid content ID/body, agree with its stored row fields, belong to an existing run, bind that run's Manifest, and match the approved memory payload and event timestamp;
- keep `assertConfirmedEngineeringMemory(store, value)` as the store-backed adapter so `VersionService` behavior remains source compatible.

In `store.ts`:

- make the reference lookup return the `PersistedVersion` it validates;
- for every `manifest.engineeringMemory` ref, validate both the exact version envelope and its confirmation chain before the Manifest insert;
- perform validation inside the existing transaction when a child Manifest is supplied, preserving all-or-nothing behavior.

Keep the bootstrap exception structural, not conditional: an empty engineering-memory list requires no confirmation; there is no special run ID or bypass flag.

**Step 3: Write RED audit tests and implement offline confirmation checks**

In `schema.ts`, add one stable bounded issue code, `ENGINEERING_MEMORY_INVALID`.

In `harness.test.ts`, copy a valid database, drop immutability triggers, and independently tamper these cases:

- the referenced memory body/domain while preserving a parsable row;
- `confirmationEventId` to a missing event;
- the confirmation event body/row/run/Manifest binding.

Recompute content IDs where needed so tests prove semantic confirmation validation rather than only existing hash checks. Assert `auditRunGraph()` is invalid and contains `ENGINEERING_MEMORY_INVALID`.

Run RED:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- harness.test.ts --reporter=verbose
```

Expected: at least one new semantic tamper remains `valid` or lacks `ENGINEERING_MEMORY_INVALID`.

Update `audit.ts` so its single read-only snapshot decodes all events needed by referenced confirmation IDs, not just events already in the descendant graph. For each memory referenced by an audited Manifest:

- validate the version hash/kind and body schema;
- resolve and validate the exact confirmation event's hash and row/body agreement;
- resolve its run and require that run's stored Manifest matches the event;
- validate type, actor, event/confirmation timestamp equality, and full approved-memory payload equality.

Report `ENGINEERING_MEMORY_INVALID` once per invalid referenced memory and continue bounded audit collection. Do not write or repair the database.

**Step 4: Convert the harness V1 fixture to the approved bootstrap design**

In `harness.ts`, update `createFixture()`/`appendV1()` so every fresh scenario database:

- creates an empty-memory bootstrap Manifest and deterministic bootstrap run;
- appends its `engineering-memory-confirmed` event before publishing V1 memory through `VersionService.publishDraft()`;
- creates M1/R1 referencing that confirmed memory;
- gives bootstrap and R1 distinct deterministic UUIDs;
- keeps R1 `parentRunId: null`;
- uses strictly increasing deterministic timestamps;
- retains the complete database event set, including the bootstrap event, in each scenario event JSON.

Mirror the same valid fixture arrangement in `run-service.test.ts` and `harness.test.ts`; tests unrelated to memory may use an empty memory list only when they are not asserting the production M1 fixture.

Run GREEN:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- store.test.ts run-service.test.ts harness.test.ts --reporter=verbose
```

Expected: all focused tests pass, including legal bootstrap confirmation and semantic audit tampering.

---

### Task 2: Share one exact Manifest-delta rule between Store and audit

**Files:**

- Create: `prototypes/p4-run-lineage/src/manifest-delta.ts`
- Modify: `prototypes/p4-run-lineage/src/store.ts`
- Modify: `prototypes/p4-run-lineage/src/audit.ts`
- Modify: `prototypes/p4-run-lineage/src/schema.ts`
- Test: `prototypes/p4-run-lineage/src/store.test.ts`
- Test: `prototypes/p4-run-lineage/src/harness.test.ts`

**Step 1: Write RED storage tests for complete deltas**

Add direct `LineageStore.createChildRun()` tests using valid, content-addressed parent/child Manifests and amendments. Cover:

- unreported `sourceCommitOid` drift;
- an unreported scalar version-ref change;
- wrong-kind, no-op, duplicate-slot, and duplicate-entry `changedRefs`;
- engineering-memory length/order drift or a changed memory slot not exactly declared;
- a legal one-slot scalar delta and a legal engineering-memory slot delta.

For each rejected child, assert the transaction persists no child Manifest, run, or amendment.

Run RED:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- store.test.ts --reporter=verbose
```

Expected: at least the unreported ref/source drift cases pass incorrectly before implementation.

**Step 2: Implement the pure exact-delta validator**

Create `manifest-delta.ts` with a single exported assertion such as:

```ts
export function assertExactManifestDelta(
  parent: RunManifest,
  child: RunManifest,
  changedRefs: RunAmendment["changedRefs"],
): void
```

The function must:

- require equal `projectId` and `sourceCommitOid`;
- compare `projectConfig`, `executionContract`, `workflow`, `autonomyPolicy`, and `qualityPolicy` by fixed slot;
- require equal engineering-memory array lengths, preserve index semantics, and compare every index;
- derive actual changed slots from the two Manifests;
- map each declared replacement to exactly one parent slot, require `from` to equal the parent ref and `to` to equal the child ref, and preserve kind;
- reject no-op declarations, duplicate declarations/slots, missing declarations, extra declarations, wrong kind, missing source, and unreported change;
- ignore only content IDs derived from the bodies (`manifestId`) and the separately validated `createdAt`.

Do not duplicate `RunService`'s Manifest-building algorithm or add an abstraction framework.

In `store.ts`, load the exact parent and child Manifests in `#validateChildRun()` and call this assertion before any child insert. Keep the existing content/kind existence checks.

**Step 3: Write RED audit tests, including incoming subtree edges**

In `schema.ts`, add one stable code, `MANIFEST_DELTA_MISMATCH`.

In `harness.test.ts`, create self-consistent tampered copies that change and rehash the child Manifest/run/amendment as necessary, so ordinary hash and row checks still pass while:

- child `sourceCommitOid` drifts without a matching declaration;
- a child version ref changes but `changedRefs` omits it;
- a declared `changedRefs` entry is no-op/duplicate/wrong-kind;
- audit is invoked once from R1 and once with the child R2 as `rootRunId`, proving the incoming parent edge is audited even when the parent is outside the descendant set.

Run RED:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- harness.test.ts --reporter=verbose
```

Expected: at least one internally rehashed semantic drift is accepted before the audit calls the shared rule.

Update `audit.ts` to load parent and child Manifests for every relevant amendment. For an incoming amendment whose child is the audit root, retain only that exact parent boundary data (parent run, Manifest, amendment, checkpoint events) needed to validate the edge; do not include unrelated ancestors or descendants. Call `assertExactManifestDelta()` for both normal graph edges and the incoming edge and map failures to `MANIFEST_DELTA_MISMATCH`.

Run GREEN:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- store.test.ts harness.test.ts --reporter=verbose
```

Expected: exact legal deltas pass; all storage and root/subtree audit drift cases fail with the stable code.

---

### Task 3: Enforce parent/checkpoint/confirmation chronology

**Files:**

- Modify: `prototypes/p4-run-lineage/src/run-service.ts`
- Modify: `prototypes/p4-run-lineage/src/audit.ts`
- Test: `prototypes/p4-run-lineage/src/run-service.test.ts`
- Test: `prototypes/p4-run-lineage/src/harness.test.ts`

**Step 1: Write RED RunService chronology tests**

Change `appendCheckpoint()` test helpers to accept an explicit timestamp. Add table-driven tests showing `createChildRun()` rejects `confirmedAt` that is:

- equal to or before the parent run's `createdAt`;
- equal to or before the chosen checkpoint event's `createdAt`.

Also retain one success case strictly later than both.

Run RED:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- run-service.test.ts --reporter=verbose
```

Expected: equal/direction-reversed cases are accepted before implementation.

**Step 2: Return the real checkpoint event and validate time before writes**

In `run-service.ts`, make `#requireSafeCheckpoint()` return the unique decoded `RunEvent`, not only its payload. Before building/persisting the child:

- parse all timestamps already accepted by Zod;
- require `confirmedAt > parent.createdAt`;
- require `confirmedAt > checkpoint.createdAt`;
- keep uniqueness, parent ownership, payload schema, and unresolved-side-effect checks unchanged.

Use one direct error message mentioning confirmation chronology; do not introduce clock services or tolerance windows.

**Step 3: Add offline chronology tamper tests and checks**

In `harness.test.ts`, copy a legal completed fixture, drop triggers, and rewrite/re-hash the amendment plus child run/Manifest timestamps so the child confirmation is equal to or earlier than the parent/checkpoint while other row/body/hash bindings remain internally consistent. Test both R1-root and R2-root audit calls.

Use existing `RUN_TIMESTAMP_MISMATCH` for this time invariant rather than multiplying issue codes. Update `audit.ts` so each relevant amendment requires:

- child run `created_at`, child Manifest `createdAt`, amendment row `created_at`, and amendment `confirmedAt` to agree;
- amendment `confirmedAt` to be strictly later than the parent run timestamp;
- amendment `confirmedAt` to be strictly later than the unique owned checkpoint event timestamp.

Do not skip chronology for the incoming child-root boundary.

Run GREEN:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- run-service.test.ts harness.test.ts --reporter=verbose
```

Expected: all chronology tests pass with stable audit outcomes.

---

### Task 4: Run the complete regression suite and commit the repaired implementation

**Files:**

- Modify as required by the three RED/GREEN cycles: `prototypes/p4-run-lineage/src/*.ts`
- Create: `.superpowers/sdd/p4-whole-review-fix-report.md` (ignored coordination report)

**Step 1: Run focused and package-wide tests**

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test --reporter=verbose
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage build
```

Expected: all P4 tests and strict package build pass, including crash retry and the full 10×10 test matrix.

**Step 2: Run repository quality gates**

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm check
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git diff --check
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 rg -n "\\bany\\b|as any|@ts-ignore" prototypes/p4-run-lineage/src
```

Expected: `pnpm check` and `git diff --check` exit 0. Review every `rg` match and confirm there is no forbidden TypeScript escape hatch; natural-language/error-message matches do not count.

**Step 3: Verify scope and write the implementation report**

The report records each test's RED failure, the minimal GREEN change, exact commands/results, crash retry result, changed paths, and any follow-up risk. Verify no shared-foundation path changed relative to merge commit `8f3c9511e7bfd199a7695c7d9669427da8927264`:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git diff --quiet 8f3c9511e7bfd199a7695c7d9669427da8927264 -- packages/prototype-kit tooling/quality tooling/prototypes
```

Expected: exit 0.

**Step 4: Commit the implementation**

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git add prototypes/p4-run-lineage
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git commit -m "fix(p4): enforce complete run lineage invariants"
```

Expected: one focused code/test commit; no evidence or ADR is included yet.

---

### Task 5: Regenerate P4 evidence and update measured ADR semantics

**Files:**

- Modify: `prototypes/p4-run-lineage/src/cli.ts`
- Modify: `prototypes/p4-run-lineage/src/cli.test.ts`
- Modify: `docs/prototypes/evidence/p4.json`
- Modify: `docs/adr/0004-immutable-run-inputs-and-lineage.md`
- Regenerate ignored: `artifacts/stage0/p4/<new-run-id>/**`

**Step 1: Make the evidence assertions expose the repaired invariants**

Add or enrich assertions so evidence directly demonstrates:

- M1's V1 engineering memory is structured, design-approved, and linked to a persisted bootstrap confirmation event;
- the bootstrap run is not R1's parent;
- every applied amendment's declared changed refs equal the complete Manifest delta and its confirmation is strictly later than parent/checkpoint;
- restart audit remains valid and the existing three tamper outcomes remain detected.

Update `cli.test.ts` for the assertion names/details and keep every assertion non-empty and deterministic.

Run:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test -- cli.test.ts --reporter=verbose
```

Expected: all CLI evidence tests pass.

**Step 2: Commit all implementation-affecting evidence code before execution**

Evidence generation requires a clean implementation commit. Re-run the package tests/build and commit `cli.ts`/`cli.test.ts` if they changed:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test --reporter=verbose
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage build
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git add prototypes/p4-run-lineage/src/cli.ts prototypes/p4-run-lineage/src/cli.test.ts
```

If the staged diff is non-empty, run the commit separately:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git commit -m "test(p4): expose repaired lineage evidence"
```

Expected: clean worktree before prototype execution. Skip the commit only when neither evidence assertion file changed.

**Step 3: Remove only the stale P4 raw evidence root and run the real prototype**

The stale ignored root is exactly `artifacts/stage0/p4/32768b8d-629c-42be-b9dd-6111138c8f30`. Delete only that resolved directory after confirming it is under this worktree; do not use a broad glob. Then run:

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage prototype
```

Expected: exit 0 and JSON output with a new run ID, current committed P4 implementation OID, a new raw root under `artifacts/stage0/p4`, and `status: "passed"`. The retained layout remains exactly 220 files: 100 SQLite databases, 100 complete event-stream JSON files, 3 tamper databases, 6 command logs, 10 scenario summaries, and 1 workload summary.

**Step 4: Validate the report and every artifact directly**

Use a strict read-only TypeScript/Node check based on `EvidenceReportSchema` from `packages/prototype-kit/src/evidence.ts` to prove:

- report parses;
- `prototype === "p4"`, `status === "passed"`, and `commitSha` equals the implementation OID used by the run;
- `commands`/`artifacts` are non-empty, every `expectedExitCodes` is non-empty, and actual exit codes are allowed;
- all assertions passed;
- provenance policy SHA is the corrected foundation value `700f088a9bac055836cb0e6f9d39af3efae471b0be4f959ffb20020b7cb4eb7f`;
- every artifact path resolves inside this worktree, exists, is non-empty when its format requires content, and matches its recorded SHA-256;
- the database/event-stream counts are 100/100 and each event stream is the complete event set of its paired database, including bootstrap confirmation;
- raw file count and report artifact count are both 220.

Do not invoke aggregate `pnpm prototypes:verify`.

**Step 5: Update ADR-0004 and commit evidence**

Update only measured claims in `docs/adr/0004-immutable-run-inputs-and-lineage.md`: bind it to the new implementation OID/run, state the valid persisted V1 memory confirmation, exact Store/audit Manifest delta, child-root incoming-edge audit, and strict parent/checkpoint chronology. Keep unmodeled lifecycle/product semantics in the deferred section.

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git diff --check
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git add docs/prototypes/evidence/p4.json docs/adr/0004-immutable-run-inputs-and-lineage.md
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git commit -m "docs(p4): refresh complete lineage evidence"
```

Expected: evidence and ADR are committed; ignored raw artifacts remain on disk for offline verification.

---

### Task 6: Independent review, final gates, and branch freeze

**Files:**

- Update ignored coordination: `.superpowers/sdd/progress.md`
- Create reviewer reports under `.superpowers/sdd/` as directed by the SDD workflow

**Step 1: Prepare a mechanical review package**

Use the `subagent-driven-development/scripts/review-package` helper for the exact implementation range beginning after this plan commit and ending at current `HEAD`. Record changed paths, diff, test output, evidence report/hash, design spec, and the implementation report. Do not hand-author a lossy substitute.

**Step 2: Run separate requirements and quality reviews**

Dispatch one fresh requirements reviewer and one fresh code-quality reviewer. Both prompts must contain exactly:

`你只能发现并上报真正在真实场景会出现的问题或者明确违反设计的问题, **你不能** 上报任何钻牛角尖的或者只存在于理论中的问题`

Requirements review checks every accepted design item and the original P4 invariants against code, tests, database/event artifacts, evidence, and ADR. Quality review checks transactionality, read-only bounded audit behavior, exact delta correctness, timestamp comparisons, confirmation lookup integrity, strict types, deterministic harness behavior, and maintenance risk. Neither reviewer may have implemented this repair.

Address only verified real findings using `superpowers:receiving-code-review`, add RED tests before behavior fixes, rerun affected gates/evidence when behavior or evidence changes, commit fixes, and send the changed range back to the same reviewer until approved.

**Step 3: Run a final whole-branch dual review**

After task-level approval, dispatch two reviewers who have not implemented P4 to review the full branch from corrected foundation `9b3a4c6ef701af35a0536e10ee2a5728c64988ff` through final `HEAD`. Include the same mandatory Chinese sentence verbatim. They must confirm:

- old runs remain fixed to V1 and all applied changes form explicit child lineage;
- legal engineering-memory confirmation is actually present in all 100 databases and complete event streams;
- exact changed-ref and chronology invariants hold at live and offline boundaries, including R2-root audit;
- crash retry remains idempotent;
- P4 evidence/ADR claims match measured artifacts;
- no shared foundation or other workstream was modified.

Fix and re-review any real finding. Do not accept self-review as a substitute.

**Step 4: Execute fresh final verification**

```bash
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm --filter @sssf/prototype-p4-run-lineage test --reporter=verbose
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 pnpm check
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git diff --check
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git diff --quiet 8f3c9511e7bfd199a7695c7d9669427da8927264 -- packages/prototype-kit tooling/quality tooling/prototypes
TMPDIR=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 TEMP=/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4/tmp/stage0 git status --short --branch
```

Also re-run the direct evidence/artifact validator from Task 5, verify no `sssf-stage0-p4-*` process remains, and confirm the only raw P4 root is the new evidence run. Expected: tests/build/typecheck/lint/import graph pass, shared paths are unchanged, tracked worktree is clean, evidence remains `passed`, all 220 hashes match, and no owned process survives.

**Step 5: Freeze and report without integrating**

Update `.superpowers/sdd/progress.md` with the implementation/evidence commit range, new foundation/provenance, exact test counts, evidence run ID/SHA/raw root, both review decisions, and residual-resource result. Report:

- final P4 branch OID;
- diff summary relative to corrected foundation;
- P4 evidence SHA-256 and new raw artifact root;
- ADR status and exact measured semantics;
- fresh P4/package/root gate results;
- task-level and whole-branch review conclusions;
- clean status and no residue.

Do not merge integration/main and do not claim Stage 0 aggregate acceptance.

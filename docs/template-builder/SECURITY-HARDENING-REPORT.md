# Template Builder — security hardening report (local only)

Date: 2026-10-18 · Repository `D:\sarkari-suchna-india` · branch `main` · HEAD `f80d753` (unchanged, nothing committed)

Scope: the five post-implementation findings in the Template Builder / Manual Publish workflow.
Local Windows workstation only. No production access, SSH, deployment, commit, push, release,
production migration, Ollama, AI-provider configuration or call, automation / scheduler / worker /
Auto-Publish / Telegram activation, `.env` change, or successful Manual Publish.

## 1. Outcome

All five findings are fixed in code and covered by new regression tests (5 new suites, **101 tests,
all passing**). The full Jest suite has **exactly the same 75 failing tests / 53 failing suites as the
recorded baseline** (0 new failures, 0 baseline failures changed) and 101 more passing tests.

| # | Finding | Status |
| --- | --- | --- |
| 1 | P0 Manual Publish fails open when a draft cannot be loaded | Fixed, tested |
| 2 | P0 Recruitment rebinding / publish-time ID override | Fixed, tested (residual items in §9) |
| 3 | P1 Duplicate-draft race | Fixed, tested (in-memory concurrency model + real-MySQL lock probe) |
| 4 | P1 Non-atomic draft corrections | Fixed, tested (single InnoDB transaction) |
| 5 | P1 Extracted values labelled "verified" | Fixed, tested |

## 2. Initial state and preservation

- Before any edit: `git status --porcelain` = **385** entries, branch `main`, HEAD `f80d753…`.
- New backup folder (existing backups untouched):
  `D:\ssi-template-builder\security-hardening-initial-20261018-1115\`
  - `git-status-porcelain.txt`, `git-diff-stat.txt`, `HEAD.txt`, `branch.txt` (initial state)
  - `files\…` — a copy of every pre-existing file before I edited it (24 files) + `SHA256SUMS.txt`
  - `pre-existing-diff-of-target-files.patch` — the user's existing diff of those files
  - `git-status-after.txt` — final status
- No reset, clean, stash, checkout/restore, formatter run, commit or push. No local data deleted.

### Final Git status comparison

385 → **392** entries. The 7 new entries are exactly this work; no pre-existing entry changed state:

```
 M server/repositories/generatorDraft.repository.js      (was clean; now modified)
?? server/lib/recruitment/publishDraftGuard.js
?? tests/securityHardening.draftBinding.test.js
?? tests/securityHardening.locksAndFinalize.test.js
?? tests/securityHardening.manualPublish.test.js
?? tests/securityHardening.reviewEvidence.test.js
?? tests/securityHardening.templateBuilder.test.js
```

(`tests/fixtures/templates/templateBuilderTransactionalFakes.js` and the `.tmp-template-builder/`
artifacts live in folders that were already untracked, so they do not add status entries.)

Each edit to a file with pre-existing changes was compared against its backup copy; only the
intended hunks differ (e.g. the three HTML files differ only in the `?v=1 → ?v=2` strings).

## 3. Findings: root cause and fix

### Fix 1 — Manual Publish fails closed (P0)

**Root cause.** In `generatePage` the draft load sat inside a `try { … } catch (ctxErr) { logger.warn }`.
`generatorDraftService.getDraftById` throws a 404 for a missing draft, and any DB error also landed
there; publishing then continued with `publishGeneratorDraftId` still set, so
`finalizeLifecyclePublish` marked the (unvalidated) draft published. Separately, the repository turned
malformed stored JSON into `{}`, and the gate returned `applies:false / allowed:true` for any payload
without a usable `templateExtraction` object, and ignored rules lacking `enabled`.

**Fix.**
- `server/controllers/admin/generator.controller.js` — `generatePage`: when `generatorDraftId` is
  supplied it must be a positive integer (400), load (404 missing / 503 storage / 500 DB error,
  message never includes the raw error), and pass `evaluateDraftForPublish` **before any side effect**.
  The warn-and-continue `catch` is gone. Inside the page transaction the draft row is re-read with
  `SELECT … FOR UPDATE` and re-validated; if it disappeared, became blocked, or its binding changed,
  the transaction is rolled back (`draft_changed_during_publish`). The draft is now marked published
  **inside the same transaction, before the HTML file is written**, so page row + draft status commit
  or roll back together; `finalizeLifecyclePublish` receives `draftMarkedInTransaction: true`.
- `server/lib/recruitment/publishDraftGuard.js` (new) — `evaluateDraftForPublish`: missing → 404,
  unreadable payload → 422, published → 409, not open → 409, gate exception → 500
  `draft_validation_failed`, gate block → 409 `template_validation_blocks_publish`, binding checks (Fix 2).
- `server/lib/recruitment/templateBuilder/publishGate.js` — fails closed: missing draft, unreadable
  payload, any Template-Builder marker (`templateExtraction` key, `origin`/`draftSource:
  "template_builder"`, `documentIntelligence.templateBuilder`) without a state object
  (`TEMPLATE_STATE_MISSING`), and structurally malformed state (`TEMPLATE_STATE_INVALID`: rule without
  key / Required-Optional / `enabled`, unknown field state, no required rule, missing extraction
  reliability / classification / matching, or a resolved state without a reviewer record).
- `server/repositories/generatorDraft.repository.js` — `parseDraftRow` keeps `{}` for listing code but
  sets `payloadInvalid: true` for malformed / non-object payloads; new `findByIdForUpdate(conn, id)`;
  `markPublished(…, conn)` and `updateDraft({ …, conn })` accept the transaction connection.
- `server/services/generatorDraft.service.js` — `lockDraftForUpdate`, `markDraftPublishedInTransaction`.
- `server/lib/recruitment/lifecycleAtomicPublish.js` — `finalizeLifecyclePublish({ draftMarkedInTransaction })`
  reloads the already-marked draft (review sync and verified-facts storage still run) instead of
  marking it again. Default behaviour for other callers is unchanged.

### Fix 2 — no recruitment rebinding / publish-time override (P0)

**Root cause.** `generatePage` used `req.body.recruitment_id` whenever present and only fell back to
the draft; `runPostPublishRecruitmentLink` likewise preferred the body. `resolveDraftRecruitmentId`
falls back to `payload.mergeContext.recruitment.id`, which a client can write through the generic draft
save, and the gate (column) and publish path (column-or-mergeContext) could therefore disagree. The
generic draft save could move a bound draft A → B.

**Fix.**
- Canonical association = the stored draft (`publishDraftGuard.canonicalRecruitmentId`): for Template
  Builder drafts **the linkage column only**; other drafts keep the existing resolution. A request
  `recruitment_id` / `recruitment_event_id` that differs from it — including naming one for an unbound
  draft — is rejected with 409 `recruitment_binding_mismatch` / `recruitment_event_binding_mismatch`
  (with both ids in the response). Repeating the canonical id is allowed.
- The same canonical ids feed the same-page guard, the in-transaction re-check, the post-publish link
  (the controller now passes the canonical ids and the already-loaded row, not `req.body`) and
  `finalizeLifecyclePublish`.
- Generic client draft save (`generatorDraft.controller.saveGeneratorDraft` →
  `saveDraft({ rejectRecruitmentRebind: true })` → `assertNoClientRebind`): a bound draft cannot be
  moved or cleared (409 `draft_recruitment_rebind_not_allowed`); a Template Builder draft cannot get or
  change any association or event through it. An unbound non-template draft can still be attached on
  save **when the existing editorial-attachment flag is on** (flag is OFF locally and was not changed).
  Internal trusted callers (lifecycle manual update, dormant runtime) are unchanged.
- Template Builder drafts: `documentIntelligence` and `validation` are now also server-owned once a
  draft has `templateExtraction` (`TEMPLATE_DRAFT_SERVER_OWNED_KEYS`), so a client save cannot rewrite
  review evidence / check results.
- Authorized association workflow (`templateBuilder.service.correctDraft`, kind `match`): validated
  recruitment id; moving an already-bound draft to another recruitment requires a reason (≥10 chars,
  `REBIND_REASON_REQUIRED`); the change is written in the same transaction as the field states and the
  audit row `draft.match.select` with `linkage: { previousRecruitmentId, recruitmentId, reason, by, at }`.
  Field states and the stage classification are untouched by a linkage change (tested).
- Stage updates: unresolved matches keep the association empty; nothing in the Template Builder
  creates a recruitment; `confirm_new` stays limited to new-recruitment notices; Manual Publish of an
  unbound stage update stays blocked even with `recruitment_id` + `confirmRecruitmentIdentity` in the request.

### Fix 3 — duplicate-draft race (P1)

**Root cause.** Duplicates were detected only when the preview was computed. Two previews of the same
PDF made before either draft existed both had `duplicate: false`; the per-run claim
(`previewed → creating_draft`) protects one run, not two runs of the same PDF. A DB error while loading
a possible duplicate draft was also treated as "not a duplicate".

**Fix** (`server/services/templateBuilder.service.js`, `server/repositories/templateBuilder.repository.js`).
- `createDraftFromRun` now runs draft creation inside `repo.withDraftCreationLock(sha256, …)` — a MySQL
  `GET_LOCK('ssi_tb_draft:<sha256[0..48]>', 10)` held on a dedicated connection (409 `IN_PROGRESS` if it
  cannot be acquired; if `RELEASE_LOCK` fails the connection is destroyed rather than returned to the pool).
- Under the lock (`createDraftLocked`) the run is re-read and duplicates are re-detected against
  committed data (`findDuplicateSources`: same sha256 draft runs whose draft still exists, plus
  monitoring updates with the same `document_hash`; only a 404 counts as "deleted").
  - Exactly one open duplicate draft in the **same document context** (same sha256, effective document
    type, family, source host, source-authorized flag and recruitment association) → the run is linked
    to it (`linkRunToExistingDraft`, conditional on status + revision), audited `draft.duplicate_reused`,
    returns `{ created:false, reused:true }`. No second draft, no second Review Center item.
  - Anything else (different context, several candidates, published draft, monitoring update) → 409
    `DUPLICATE_NOTICE` (`detectedAt: "draft_creation"`) and the stored preview is refreshed to show it.
- Human override kept but stricter: `confirmDuplicate` needs a reason (≥10 chars,
  `DUPLICATE_REASON_REQUIRED`); the confirmation records which draft / update ids it covers; a duplicate
  that appears later is not covered. Override is audited (`run.duplicate_confirmed`, and
  `draft.created.details.duplicateOverride`). A duplicate first seen at draft time can be overridden too.
- Conflict recovery: a lost claim or link race re-reads the run and returns the winner's draft.
- Different PDFs never merge (title similarity is not used).

### Fix 4 — atomic draft corrections (P1)

**Root cause.** `correctDraft` performed three independent autocommit writes — `updateRunResult`, then
`saveDraft`, then `bindDraftRecruitmentLinkage` — plus an audit write outside any transaction. A failure
after the first write left the run and the draft with different field states.

**Fix.** Both tables are InnoDB in the same MySQL database (verified, §7), so a single transaction is used:
`correctDraft` computes the new result, then in `inTransaction`: `lockRun` (`SELECT … FOR UPDATE`) and
`lockDraftForUpdate` (lock order run → draft everywhere), verifies run revision, run status, run↔draft
link, draft open and (for a linkage change) the binding it validated against; then
`updateRunResult(…, conn)`, `writeTemplateDraftState(conn, …)` (field states, review evidence, validation
and optional authorized linkage in one `UPDATE`), and the audit row `audit(conn, …)`. Any failure rolls
back all of it; the audit row exists only for committed corrections. The merge uses the **locked**
draft payload, so a concurrent Generator body edit is not overwritten. A client may send the run
`revision` (now returned as `runRevision` by `getDraftState` and sent by the UI); stale → 409.
Client-supplied `state` / `correction` / `gate` keys are ignored (Joi strips unknown keys and the
service builds corrections itself; tested).

### Fix 5 — extracted values never shown as verified (P1)

**Root cause.** `toReviewEvidence` mapped `extracted → "verified"` and `manually_corrected → "verified"`,
and the shared panel `admin-review-evidence.js` rendered `"verified"` as "Verified in source".

**Fix.**
- `templateExtraction.toReviewEvidence` emits the stored state one-to-one (`extracted`, `unverified`,
  `verified`, `manually_corrected`, `uncertain`, `conflicting`, `missing`, `exception`), adds
  `statusModel: "template_field_state"`, `sourceFound` (page + evidence present; separate from status)
  and `review` provenance (action, actor, time, reason, note). `reviewEvidenceStatus` shows a
  human-resolved state only with the reviewer action that produces it (`fieldValidation.hasReviewerProvenance`;
  `verified` ← verify/choose, `manually_corrected` ← set, `exception` ← exception, not stale); otherwise
  `verified` is shown as `extracted` and the others as `uncertain`; unknown states are `uncertain`.
- The publish gate applies the same rule: a resolved state without a reviewer record blocks
  (`TEMPLATE_STATE_INVALID`). Only `applyCorrection` (verify / choose / set / exception, server-side,
  actor-stamped) can produce resolved states — extraction, viewing, saving or auto-population cannot.
- `public/assets/js/admin-review-evidence.js`: Template Builder evidence uses plain labels
  ("Extracted — not yet verified by a person", "Verified by a reviewer against the PDF", "Corrected by
  a reviewer", "Exception recorded by a reviewer", …) with a reviewer line (who / when / reason); source
  page and evidence stay in their own columns; an unexpected status reads "Unknown state — treat as not
  verified". Rendering is read-only (input object is not mutated — tested with a frozen object).
- Repository audit for the same mistake: the older document-intelligence pipeline
  (`documentIntelligence/reviewEvidence.js`) uses `"verified"` for an **automatic grounding check**.
  Its server value is unchanged (other code and tests depend on it), but its label is now
  "Found in source text (automatic check — not verified by a person)". The Template Builder Review
  Center panel (`admin-template-review.js`) already used correct labels; no other server code consumes
  review-evidence statuses.
- Cache versions bumped `?v=1 → ?v=2` for `admin-review-evidence.js` / `review-evidence.css` (Generator,
  Review Center, Template Builder pages) and `admin-template-builder.js`.
- Drafts created before this change keep their stored evidence (no data rewrite); because it has no
  `statusModel`, the panel shows the "automatic check — not verified by a person" label for it.

## 4. Changed files and key functions

New:

| File | Purpose |
| --- | --- |
| `server/lib/recruitment/publishDraftGuard.js` | `evaluateDraftForPublish`, `canonicalRecruitmentId`, `parseRequestedId` |
| `tests/securityHardening.manualPublish.test.js` | Fix 1 + 2 controller regressions (31 tests) |
| `tests/securityHardening.draftBinding.test.js` | generic-save rebind guard, server-owned metadata, tx helpers, payload flag (15) |
| `tests/securityHardening.templateBuilder.test.js` | Fix 2/3/4/5 service regressions (23) |
| `tests/securityHardening.reviewEvidence.test.js` | Fix 5 adapter, renderer, resolution rules (24) |
| `tests/securityHardening.locksAndFinalize.test.js` | named lock, locked reads, finalize sequencing (8) |
| `tests/fixtures/templates/templateBuilderTransactionalFakes.js` | in-memory store: undo-journal transactions, row-lock mutexes, per-sha mutex |
| `docs/template-builder/SECURITY-HARDENING-REPORT.md` | this report |

Modified (all backed up first):

| File | Change |
| --- | --- |
| `server/controllers/admin/generator.controller.js` | `generatePage` fail-closed draft load/validation, canonical binding, locked re-check, in-tx mark, canonical post-publish link; `sendDraftCheckFailure` |
| `server/controllers/admin/generatorDraft.controller.js` | `saveGeneratorDraft` passes `rejectRecruitmentRebind: true`; 4xx responses include `code` |
| `server/services/generatorDraft.service.js` | `TEMPLATE_DRAFT_SERVER_OWNED_KEYS`, `assertNoClientRebind`, `saveDraft({ rejectRecruitmentRebind })`, `lockDraftForUpdate`, `markDraftPublishedInTransaction`, `writeTemplateDraftState` |
| `server/repositories/generatorDraft.repository.js` | `parseDraftRow` (`payloadInvalid`), `findByIdForUpdate`, optional `conn` on `updateDraft` / `markPublished` |
| `server/lib/recruitment/lifecycleAtomicPublish.js` | `finalizeLifecyclePublish({ draftMarkedInTransaction })` |
| `server/lib/recruitment/templateBuilder/publishGate.js` | fail-closed gate, `stateProblems`, `isTemplateBuilderDraftPayload` |
| `server/lib/recruitment/templateBuilder/fieldValidation.js` | `RESOLUTION_ACTIONS`, `hasReviewerProvenance` |
| `server/lib/recruitment/templateBuilder/templateExtraction.js` | `toReviewEvidence`, `reviewEvidenceStatus`, `REVIEW_EVIDENCE_STATUS` |
| `server/services/templateBuilder.service.js` | `findDuplicateSources`, `detectDuplicate`, `confirmationCovers`, `createDraftFromRun` / `createDraftLocked` / `confirmDuplicateOverride` / `sameDocumentContext`, transactional `correctDraft`, `getDraftState.runRevision` |
| `server/repositories/templateBuilder.repository.js` | `lockRun`, `updateRunResult(…, conn)`, `linkRunToExistingDraft`, `withDraftCreationLock`, `findDraftRunsBySample` returns document context |
| `server/validations/templateBuilder.validation.js` | optional `revision` on draft corrections |
| `public/assets/js/admin-review-evidence.js`, `public/assets/css/admin/review-evidence.css` | Fix 5 labels / provenance line / row styles |
| `public/assets/js/admin-template-builder.js` | duplicate-override reason prompt, sends `runRevision`, candidate select passes note |
| `private/generator.html`, `private/admin-recruitment-review-queue.html`, `private/admin-template-builder.html` | asset `?v=1 → ?v=2` only |
| `tests/templateBuilder.publishGate.controller.test.js`, `tests/generatorManualPublish.combinedExistingRecruitment.test.js` | draft-service mock gains `lockDraftForUpdate` / `markDraftPublishedInTransaction`; resolved fixture fields carry a reviewer record |
| `tests/templateBuilder.lib.test.js` | gate fixture's `verified` field carries a reviewer record |
| `tests/templateBuilder.service.test.js` | fakes gain the new repo / draft-service methods; duplicate override uses a ≥10-char reason |
| `tests/draftQuality.identityReview.test.js` | pinned asset version `v=1 → v=2` |

No migration was added or applied; existing schema and constraints were sufficient.

## 5. Transaction, locking and uniqueness strategy

| Operation | Mechanism |
| --- | --- |
| Manual Publish | Pre-transaction validation (no side effects on failure) → page transaction: `generator_drafts … FOR UPDATE` re-check → page write → draft `status='published'` (conditional `WHERE status='draft'`) → HTML file → commit. Post-commit lifecycle steps stay best-effort as before. |
| Draft correction | One InnoDB transaction: run `FOR UPDATE` → draft `FOR UPDATE` → revision/link checks → run `UPDATE … WHERE revision = ?` → draft `UPDATE` (state + linkage) → audit `INSERT`; any error → rollback. |
| Draft creation per PDF | MySQL named lock `GET_LOCK` keyed by sha256 (serializes across requests and processes) + existing conditional run claim + conditional run link; recheck of committed duplicates under the lock. |
| Lock order | run → draft (corrections); draft only (publish). No cycle, so no deadlock between the two. |

Why no new unique index: a correct key would have to allow explicit human duplicate overrides and
different document contexts for the same bytes; a broad `UNIQUE(sample_sha256)` would wrongly merge
legitimately different documents. The named lock plus the under-lock recheck gives one logical draft
without a schema change.

## 6. Verification (actual results)

| Check | Result |
| --- | --- |
| New suites (5) | **101 / 101 pass** |
| Existing related suites (Template Builder ×6, generator drafts, Manual Publish combined, post-publish link, lifecycle wiring/hardening, evidence UI, asset versions, RRQ controller, …) | pass, except 2 tests that are in the baseline (`generatorDraftId.savePayload` UI copy, `recruitmentReviewQueue.controller` reject) |
| Full Jest (`--runInBand`) | 53 failed suites / **75 failed** / 1 skipped / **8123 passed** (408 suites). Previous recorded run: 75 failed / 8022 passed. |
| Failing-test diff vs baseline | **identical**: 0 new failing tests, 0 new failing suites (compared by exact title and suite path; lists in `.tmp-template-builder/security-hardening-failing-{tests,suites}.txt`) |
| ESLint on every changed / new server and test file | 0 problems in new code; 2 pre-existing findings remain (`buildErr` unused in `generator.controller.js`, `no-useless-assignment` in `generatorDraft.controller.js` — both present in the backup copies) |
| `node --check` on changed browser scripts | pass |
| Concurrency control test | with the per-PDF lock disabled the same interleaving creates **two** drafts; with it, one — the test detects the race it guards |
| Automation state (real `.env`, booleans only) | `AUTO_PUBLISH_ENABLED=false`, `isAutoPublishBlocked()=true`, master / scheduler / worker / cron flags false; only `AUTOMATION_SOURCE_MUTATIONS_ENABLED` is true (pre-existing code default, unchanged); editorial attachment OFF; `TEMPLATE_BUILDER_AI_ASSIST` and `LOCAL_AI_PROVIDER` unset |
| `.env` | not modified (last write 2026-09-25) |

Not run: repository-wide `npm run lint`; a logged-in browser session (none was available and auth was
not changed — UI rendering was verified with fake-DOM tests only); an end-to-end race against the real
database (would have written test rows into the local data).

## 7. Local database (read-only probe)

`.tmp-template-builder/security-hardening-db-readonly-probe.js` (refuses non-local hosts and
`NODE_ENV=production`; no INSERT / UPDATE / DELETE / DDL; named locks only):

- MySQL 8.4.9, `jobportal`, isolation `REPEATABLE-READ`, `innodb_lock_wait_timeout` 50 s.
- `generator_drafts`, `extraction_template_runs`, `extraction_template_audit`, `pages`,
  `recruitment_review_queue`: all **InnoDB** (row locks + transactions available; locking reads see the
  latest committed row).
- `GET_LOCK` on two pool connections: first acquires, second is refused while held, second acquires
  after release.

## 8. HTTP behaviour summary (Manual Publish with `generatorDraftId`)

| Condition | Response | Side effects |
| --- | --- | --- |
| id not a positive integer | 400 `invalid_draft_id` | none |
| draft missing | 404 `draft_not_found` | none |
| DB error loading | 500 / 503 `draft_load_failed` | none |
| unreadable payload | 422 `draft_payload_unreadable` | none |
| already published / not open | 409 | none |
| gate exception | 500 `draft_validation_failed` | none |
| gate blocks (incl. missing / malformed state) | 409 `template_validation_blocks_publish` | none |
| request recruitment / event ≠ stored binding | 409 `recruitment_binding_mismatch` / `recruitment_event_binding_mismatch` | none |
| draft changed between check and lock / not open at mark time | 409 `draft_changed_during_publish` | transaction rolled back, no file write |

## 9. Residual risks (not changed, with reason)

1. **Non-template drafts** still fall back to `payload.mergeContext.recruitment.id` when the linkage
   column is empty, and `mergeContext` is writable through the generic save. A publish request can no
   longer override the binding, but the stored fallback itself is client-influenced. Left as is to avoid
   breaking the existing UPDATE-draft / Combined Preview flow; Template Builder drafts use the column only.
2. Request `event_type` still influences lifecycle classification and stage projection for draft
   publishes (outside the five findings).
3. Other existing binding paths — Review Center attach (`applyParentToDraftAndReview` →
   `bindDraftRecruitmentLinkage`), Recruitments draft binding (`recruitmentDraftBinding.service`), the
   dormant production runtime — were not modified; they write the binding without a Template Builder
   audit row. They are authorized admin / internal flows; their audit coverage is whatever they had before.
4. If saving the Review Center item fails after the draft was created, a retry returns the draft but
   does not recreate the missing review item (pre-existing behaviour).
5. Post-commit lifecycle steps (review sync, page linkage, event activation, stage projection) remain
   best-effort after the page + draft commit, as designed before; failures are still reported as
   `repairNeeded`.
6. The duplicate guarantee relies on the MySQL named lock (single database server) rather than a unique
   constraint; legacy duplicate confirmations without recorded ids are honoured as before.
7. Concurrency and rollback tests run against an in-memory model of InnoDB row locks and `GET_LOCK`;
   the real primitives were verified read-only (§7), but the full race was not executed on the real DB.

## 10. Confirmation

No production access, SSH, deployment, release, commit, push or production migration occurred. No
Ollama or AI provider was installed, configured or called; no external request was made. Automation,
scheduler, workers, auto-drafting, Auto-Publish and Telegram remain disabled; Auto-Publish remains
hard-locked. Authentication and `.env` were not changed. No successful Manual Publish was performed:
controller tests run fully mocked (no DB, no files), and valid-path tests are stopped before commit
except one explicitly mock-only wiring test.

# Residual risk hardening — draft binding, lifecycle `event_type`, association audit, HTML recovery

Date: 2026-10-18 · Repository `D:\sarkari-suchna-india` · branch `main` · HEAD `f80d753` (unchanged, nothing committed)

Local Windows workstation only. No production server, SSH, VPS, production database/URL or deployment
system was contacted. No commit, push, deploy, migration, stash, reset, checkout/restore or clean.
No `.env` change, no AI provider / Ollama call, no automation / scheduler / worker / Telegram activation,
and **no Publish was performed** (manual or automatic).

## 1. Outcome

| Risk | Status |
| --- | --- |
| A — ordinary draft recruitment binding | **Fixed, tested.** Stored linkage columns are the only binding for every draft; content / request can never supply, replace or override it; conflicting or ambiguous drafts fail closed. |
| B — `event_type` vs canonical lifecycle | **Fixed, tested.** Lifecycle decision is made on the server from the bound `recruitment_events` row and the recruitment's active events; request `event_type` is intent only. |
| C — audit of attach / bind / rebind | **Fixed for the draft and page association workflows** (audit row in the same transaction, rollback on audit failure, actor from `req.user`, reason rules). Review-item, monitoring-update link and bulk-delete cleanup remain unaudited (§4, §8). |
| D — HTML write vs DB commit | **Fixed, tested.** HTML is staged before COMMIT and atomically renamed after it; a failed rename returns an explicit recovery-required error; idempotent recovery endpoint rewrites the file from the committed row. |
| Browser verification | **Blocked for authenticated steps** (no logged-in session; credentials not requested, auth not bypassed). Plan in §6; unauthenticated read-only checks done. |

Tests: 4 new suites, **106 new tests, all passing**. Full Jest: **75 failed / 53 failed suites — identical to the
recorded baseline** (0 new, 0 changed), 8229 passed (+106).

## 2. Initial state and preserved WIP

- HEAD `f80d753bcd48c00d922a72a26fadcd1023ca8866`, branch `main`, `git status --porcelain` = **392** entries (same as the end of the previous hardening report). No stash exists.
- `.env` SHA-256 recorded before work (value never printed): `D24752A2…9058`; last write 2026-09-25.
- New backup folder (existing backups untouched): `D:\ssi-template-builder\residual-risk-hardening-initial-20261018-115828\`
  - `HEAD.txt`, `branch.txt`, `git-status-porcelain.txt`, `git-diff-stat.txt`, `tracked-files.txt`, `untracked-files.txt` (1353), `env-sha256.txt`
  - `files\…` — copy of every file before I edited it (48 files, WIP and clean) + `files\SHA256SUMS.txt` (hash + git state of each)
  - `pre-existing-diff-of-target-files.patch` — the user's existing diff of those files
  - `git-status-after.txt`, `SHA256SUMS-after.txt` — final state

## 3. Findings and fixes

### Risk A — ordinary draft binding

**Trace.** Draft creation/save (`generatorDraft.controller.saveGeneratorDraft` → `generatorDraft.service.saveDraft`) →
`generator_drafts.recruitment_id / recruitment_event_id` (+ `payload.mergeContext`) → Manual Publish
(`generator.controller.generatePage` → `publishDraftGuard.evaluateDraftForPublish`) → same-page guard, combined
content, in-transaction re-check, post-publish link, `finalizeLifecyclePublish`.

**Gap.** For non–Template-Builder drafts `canonicalRecruitmentId` used `resolveDraftRecruitmentId`, which falls back to
`payload.mergeContext.recruitment.id` when the column is empty. `mergeContext` is preserved only when the client omits
it, so a generic save could plant `mergeContext.recruitment.id`, and the next publish would bind the page (linkage,
event activation, stage projection) to that recruitment. Separately, a publish **without** a draft accepted body
`recruitment_id` / `recruitment_event_id` and finalize linked the page and projected the stage even with the editorial
attachment flag OFF, without checking that the event belongs to the recruitment.

**Fix.**
- `publishDraftGuard.canonicalRecruitmentId` = linkage column only, for every draft. New `checkDraftAssociation`:
  - event without recruitment → 409 `draft_association_conflict`;
  - content refers to a recruitment/event while the stored one is empty, malformed reference (string, array, object id) or
    a stage-update type without any binding → 409 `draft_association_ambiguous` (held for review, never auto-bound);
  - content refers to a different recruitment/event → 409 `draft_association_conflict`;
  - Template Builder drafts keep ignoring payload hints (their association is set only by the audited TB workflow; the
    previous hardening test for that is unchanged).
  - `resolveDraftRecruitmentId` itself is unchanged (display helper with its own test) but no longer feeds publish.
- Generic client save (`assertNoClientAssociationHints`): payload keys `recruitment_id`, `recruitmentId`,
  `recruitment_event_id`, `recruitmentEventId`, `event_id`, `eventId`, `event_type`, `eventType` → 409; a client
  `mergeContext` whose recruitment / event id / event type differs from the stored one (or is new) → 409. An unchanged
  stored `mergeContext` re-sent by an older client still saves. (The Generator UI never sends these keys.)
- Manual Update (`createManualRecruitmentUpdate`) strips `mergeContext` and the same keys from the client payload; the
  draft's association comes only from the request's parent recruitment + created event.
- Publish without a draft: invalid ids → 400; event without recruitment → 409; with the editorial flag OFF a body
  `recruitment_id` is accepted only if it equals the existing page's own `pages.recruitment_id` (checked on the locked
  row inside the transaction, rollback otherwise) → 409 `recruitment_binding_requires_workflow`. With the flag ON the
  editorial attachment stays an explicit, now audited, admin action.
- All later steps (same-page guard, combined content, in-tx re-check, post-publish link, finalize) use the same
  canonical ids; finalize/post-publish linkage never moves a page owned by another recruitment (`allowRebind:false`).
- Existing local data: read-only probe found **0** of 11 open drafts with an ambiguous / conflicting content reference
  (`.tmp-template-builder/residual-risk-db-readonly-probe.js`). Nothing was rewritten.

### Risk B — `event_type` and the canonical lifecycle

**Canonical source.** `recruitment_events` (`event_type` enum of the 13 types in `lifecycleSafety`, `status`
pending/active/superseded/cancelled, `sequence_order` from `EVENT_SEQUENCE`) with `authoritativeRecruitmentStage`
(latest active event = stage; superseded/cancelled never). The Phase 64/96/144 transition modules are advisory-only and
are not used by persistence, so no parallel model was added.

**Gap.** `generatePage` trusted `req.body.event_type` (normalised only) for the lifecycle classification, the same-page
guard and the stage projected by finalize. Over HTTP Joi currently strips it (not in `adminPagePayloadSchema`), but the
controller did not validate it, the bound event was looked up with errors ignored, its recruitment was never compared,
and a stale (superseded) or older event could project the stage backwards.

**Fix** — `server/lib/recruitment/publishLifecycleGuard.js` (`evaluatePublishLifecycle`, `resolvePublishLifecycle`):
- request `event_type` must be one of the 13 known types (else 400 `invalid_event_type`) and must equal the bound
  event's type (409 `event_type_mismatch`); without a bound event it is refused (409 `event_type_not_verifiable`, or the
  existing `recruitment_required_for_lifecycle_update` when there is no recruitment);
- bound event must exist (409 `recruitment_event_not_found`), belong to the canonical recruitment (409
  `recruitment_event_binding_conflict`), be a supported/mappable type, and be pending/active (superseded/cancelled →
  409 `lifecycle_event_stale`; other → 409 `lifecycle_event_state_invalid`);
- draft content describing another stage → 409 `draft_event_type_conflict`; stage-update draft without a bound event →
  409 `stage_update_event_missing`;
- transition rule from the event model: if another **active** event of the same recruitment is newer (higher
  `sequence_order`, or same order and higher id), publishing an older stage is refused (409
  `lifecycle_transition_not_allowed`). Only `correction` may follow a later stage: it is published as a page update with
  `projectStage:false`, and the response note says the stage stays at the later event;
- events unreadable → 503 `lifecycle_state_unavailable` (fail closed);
- inside the page transaction the event row is re-read `FOR UPDATE`; replaced/cancelled/moved → rollback, 409
  `lifecycle_changed_during_publish`;
- finalize receives the server type and `projectStage`; `projectStage:false` never writes `lifecycle_state`;
- `confirmRecruitmentIdentity` can never create a recruitment for a stage update (lifecycle update or downstream
  content hint), in addition to the earlier rejections.
- Replays: draft publishes stay blocked by `draft_already_published`; re-publishing the current active event is
  idempotent (no new event, no stage regression).

### Risk C — association audit

Existing conventions: the admin activity log (`adminActivity.service`, JSON file, best-effort, written after the
mutation) and the enterprise audit table `automation_audit_log` (InnoDB, present locally: actor, entity, action,
status, `detail_json`, ip, user agent, request id). The Template Builder already writes `extraction_template_audit`
in its correction transaction. No new audit framework or table was added.

New `server/services/associationAudit.service.js`:
- `runAuditedAssociationChange` — checks the audit table exists (else 503 `association_audit_unavailable`, before any
  mutation), opens a transaction, runs the locked re-read + UPDATE + audit `INSERT` on the same connection, commits;
  any error (including the audit insert) rolls back. 4xx refusals are recorded best-effort as `status:"rejected"`
  (ids and error code only) via the existing `auditEnterprise.recordEvent`.
- Audit row: `event_type='association_change'`, `category='workflow'`, actor, entity type/id, action, ip, user agent,
  request id; `detail_json` = workflow, previous / next association, reason, actor id, ISO timestamp.
- Actor from `req.user` (`auditContextFromRequest`) or a named system workflow (`system:<workflow>`); a missing actor
  fails closed. Body fields are never used as actor (tested with a forged `actor`/`audit` in the body).
- Reason: optional text ≤ 500 chars (control characters removed); **required (≥ 10 chars) for a rebind** (draft or page
  moving from recruitment A to B) → 409 `association_reason_required`.
- Publish-time association / lifecycle refusals are logged with `logger.warn("generator: publish association check
  rejected", …)` — code, actor, request id, draft id and the ids involved; no content.

Historical rows were not fabricated. Inventory in §4.

### Risk D — HTML write vs DB commit

**Actual previous behaviour.** Inside the transaction: page row → draft marked published → `writeJobHtmlFile`
(direct, non-atomic overwrite of `generated/jobs/{slug}.html`) → `removeOldJobFile` → COMMIT. A write failure rolled
back correctly, but a COMMIT failure left the **new HTML live and the old-slug file deleted** with the DB rolled back
(published content without a page row, or a live page changed while the DB says otherwise), and a crash during the
overwrite could leave a truncated live file. Errors after COMMIT were answered "Internal Server Error" while committed.

Design in §5.

## 4. Association workflow inventory

| Workflow | Route → controller → service → mutation | Audit before | Now | Atomic | Tests |
| --- | --- | --- | --- | --- | --- |
| Generic draft save (editorial attach, flag ON only) | `POST /api/admin/generator-drafts` → `saveGeneratorDraft` → `saveDraft({rejectRecruitmentRebind})` → `generator_drafts` UPDATE/INSERT | activity JSON, no old/new, after the write | `draft.recruitment.save_bind` / `create_bound` rows; locked re-read refuses a binding changed meanwhile; hints rejected (Risk A) | yes | `residualRisk.associationAudit`, `generatorDraft.service`, `securityHardening.draftBinding` |
| Recruitments → Draft binding attach / detach / replace | `POST /api/admin/recruitments/:id/draft-binding/{attach,detach,replace}` → `recruitmentDraftBinding.controller` → service → `updateDraftLinkage` | activity JSON (recruitment id only, after the write); **replace was detach + attach in two autocommits** | rows `draft.recruitment.attach / detach / event_change`; replace = one transaction (failed attach rolls the detach back); optional `reason` accepted by Joi | yes (editorial-review JSON store updated after commit, as before) | `residualRisk.associationAudit`, `recruitmentDraftBinding.service/controller` |
| Review Center Needs Matching attach / create_parent | `POST /api/admin/recruitment-review-queue/:id/resolve-matching` → `resolveNeedsMatchingHandler` → `resolveNeedsMatching` → `applyParentToDraftAndReview` → `bindDraftRecruitmentLinkage` | none for the draft linkage | draft linkage audited with the admin + `notes` as reason; moving a draft bound elsewhere needs notes ≥ 10 chars, checked **before** any event/link is created | draft: yes | `residualRisk.associationAudit`, `recruitmentLifecycleAttachLinkage` |
| ↳ review item recruitment (`bindReviewItemRecruitment`) and monitoring update link (`linkUpdate`) in the same flow | service → `recruitment_review_queue` / `updates` UPDATE | none | **unchanged — unresolved** (§8) | no | — |
| Lifecycle Manual Update | `POST /api/admin/recruitments/:id/manual-update` → `createManualRecruitmentUpdateHandler` → `createManualRecruitmentUpdate` → `saveDraft` + `bindDraftRecruitmentLinkage` | activity JSON | draft binding audited with the admin; client payload association keys stripped | draft: yes | `residualRisk.draftAssociation`, `manualUpdateLifecycle.regression` |
| Template Builder correction `match` | `POST /api/admin/template-builder/drafts/:draftId/corrections` → `correctDraft` → `writeTemplateDraftState` | `extraction_template_audit` in the same transaction (previous hardening) | unchanged | yes | `securityHardening.templateBuilder` |
| Template Builder draft creation binding | `POST …/runs/:id/create-draft` → `createDraftLocked` → `bindDraftRecruitmentLinkage` | none for the binding | audited, actor = reviewer, reason = run/match | yes | `templateBuilder.service` |
| Page ↔ recruitment link / unlink | `POST/DELETE /api/admin/page-linkages` → `recruitmentPageLink.controller` → `linkPage / unlinkPage` → `pages` UPDATE | activity JSON after the write; **silent move A → B allowed** | `page.recruitment.link / rebind / event_change / unlink`; rebind needs a reason; optional `reason` in Joi | yes | `residualRisk.associationAudit`, `recruitmentPageLink.service/controller` |
| Manual Publish finalize linkage | `generatePage` → `finalizeLifecyclePublish` → `linkPage(allowRebind:false)` | none | audited as the publishing admin; never moves an owned page | linkage + audit: yes (post-commit step, failure → existing `repairNeeded`) | `recruitmentLifecycle.hardening`, `residualRisk.lifecycleEventType` |
| Manual Publish editorial post-link (flag ON) | `runPostPublishRecruitmentLink` → `linkPage` | none | audited, `allowRebind:false` | yes | `postPublishRecruitmentLink`, `residualRisk.draftAssociation` |
| Manual Publish association checks | `publishDraftGuard`, `publishLifecycleGuard` (read-only) | 5xx logged only | 4xx refusals logged (ids/codes/actor/request id) | n/a | `residualRisk.draftAssociation`, `residualRisk.lifecycleEventType` |
| Recruitment bulk delete cleanup | `recruitmentBulk.service.cleanupRelated` → `clearLinkagesByRecruitmentId`, `deleteEventsByRecruitmentId` | none | **unchanged — unresolved** (§8) | no | — |
| Dormant production runtime (automation) | `productionRuntime/index.js` → `repo.updateDraftLinkage` directly | none | **read-only review, unchanged** (automation OFF); its `saveDraft` calls now go through the audited path | — | — |

## 5. HTML failure recovery design and failure-injection results

**Publish ordering (`generatePage`).**
1. Build HTML (failure → rollback, nothing staged).
2. DB writes + draft marked published (transaction).
3. `stageJobHtmlFile` writes `generated/jobs/.{slug}.{pid}-{rand}.tmp` (`wx`; never served — not `.html`). Failure →
   rollback, temp removed, 500 `page_html_stage_failed`, live file untouched.
4. COMMIT. Failure → staged temp discarded, live file untouched, 500.
5. `commitStagedJobHtmlFile` = same-directory `rename` (atomic replace). Old-slug file is removed **only after** a
   successful replace.
6. Rename failure after COMMIT → temp discarded; DB lifecycle steps (review sync, linkage, event, stage) still run
   once against the committed page; response **500** `page_html_write_failed_after_commit` with `committed:true`,
   `recoveryRequired:true`, page id/slug, `expectedContentSha256`, status/recovery URLs; activity log
   `page_publish` = fail and `page_html_write_failed_after_commit`. Never a success response.
7. Any other error after COMMIT → 500 `publish_post_commit_error`, `committed:true` (no false "nothing saved").
- Generator UI: on either committed error it shows "RECOVERY REQUIRED" with the recovery calls and blocks another
  Manual Publish on that screen (a second publish of a draft-less new page would otherwise create a duplicate).
  `generator.js` cache version `v=24 → v=25`.

**Detection and recovery** (`server/services/pageHtmlRecovery.service.js`, admin-only routes in `page.routes.js`):
- `pages.content` holds the exact rendered HTML, so the committed row is the source of truth; no schema change and no
  migration were needed.
- `GET /api/admin/pages/:slug/html-status` → `in_sync | html_missing | html_stale | db_content_missing` with both hashes.
- `GET /api/admin/pages/html-consistency?limit=` → read-only scan of active pages, lists drifted ones.
- `POST /api/admin/pages/:slug/html-recovery` `{ "confirm": true, "expectedContentSha256"? }` → rewrites only
  `generated/jobs/{slug}.html` atomically from the row; in-sync → no write (idempotent); pinned hash ≠ current row →
  409 `page_version_changed`; trashed page → 409; no stored HTML → 409; unsafe slug → 400; re-checks after writing and
  converges if a publish committed meanwhile (≤ 3 attempts); failure → 500 `page_html_recovery_failed` with the state.
  It reads only the page row: no DB write, no page/event/draft/recruitment created, no gate bypass, never deletes files.
  Activity log `page_html_recovered` / `page_html_recovery_noop` / fail.
- No outbox/queue/worker was added or enabled (none exists for page files; `pageBulkRegenerate` re-renders and rewrites
  `pages.content`, so it is not a recovery path).

**Failure-injection results** (`tests/residualRisk.htmlRecovery.test.js`, real file system in a per-test temp dir +
mocked controller; all pass):

| # | Case | Result |
| --- | --- | --- |
| 1 | failure before HTML write | file helper: no file, no temp; controller: rollback, no stage, no commit |
| 2 | temp-file write failure (injected `ENOSPC`) | live file unchanged, no temp; controller 500 `page_html_stage_failed`, rollback |
| 3 | atomic rename failure (directory at target) | `JOB_HTML_REPLACE_FAILED`, old target intact, temp removed |
| 4 | DB commit then rename failure | 500 `page_html_write_failed_after_commit`, `committed:true`, sha + URLs, finalize once, one insert, no old-file removal |
| 5 | recovery retry | file restored, hash = row |
| 6 | same recovery again | `recovered:false`, no write, mtime unchanged |
| 7 | row present, HTML missing / stale | `html_missing` / `html_stale` detected |
| 8 | version mismatch | 409 `page_version_changed`, file untouched; correct pin succeeds |
| 9 | duplicates during recovery | only `findRowBySlug` used, no other files |
| 10 | recovery failure | 500 `page_html_recovery_failed` with state; retry succeeds after the fault is removed |
| + | COMMIT failure after staging | temp discarded, live file never replaced |
| + | publish committed during recovery | converges to the newer row (2 attempts) |

## 6. Browser test plan and execution status

**Environment observed.** A user-started dev server (nodemon, `server/server.js`) listens on port 3000 and binds
`0.0.0.0` per the existing configuration (not changed). It auto-restarted on my file edits and started cleanly (MySQL
reachable, scheduler dormant). I ran no `npm run dev`, bootstrap or migration command. Opening
`http://localhost:3000/admin` redirected to `/login`: **no authenticated session exists**. I did not enter credentials,
did not touch `ADMIN_DEV_AUTO_LOGIN` or any flag, and added no bypass. The check tab was closed; the user's two existing
tabs were left as they were.

**Executed without a session (read-only):** `GET /api/admin/pages/html-consistency`,
`GET /api/admin/pages/some-page/html-status`, `GET /api/admin/page-linkages/page?slug=x` → all **401** (new routes are
mounted behind admin auth).

**Plan for an authenticated run** (needs the user to sign in at `http://localhost:3000/login` in the Cursor browser;
localhost only; disposable fixtures only; no existing record is re-bound):
1. Confirm signed-in state and URL (`/admin` shows the dashboard, not `/login`).
2. Template Builder (`/admin/template-builder`): process a disposable fixture PDF from `tests/fixtures/templates/` →
   preview only (do not create a draft unless step 4 needs one; if created, note its id as test-owned).
3. Review evidence labels: extracted fields read "Extracted — not yet verified by a person"; verified only after a
   reviewer action.
4. Negative association test on a **test-owned** unbound draft: from DevTools, `POST /api/admin/generator-drafts`
   with `payload.mergeContext.recruitment.id` or `payload.recruitment_id` → expect 409
   `draft_recruitment_rebind_not_allowed`; draft unchanged.
5. `event_type` / mismatch at API level without publishing: `POST /api/admin/pages` with the test draft id and a
   forged `recruitment_id` → 409 `recruitment_binding_mismatch` (rejected before any transaction). Note: Joi strips
   `event_type` over HTTP, so the forged-`event_type` path is covered by controller tests only.
6. Audit: after an explicit, test-owned bind in Recruitments → Draft binding (only on a disposable recruitment/draft
   pair), check the `automation_audit_log` row (actor, previous/next, reason) via a read-only query.
7. HTML failure/recovery: run only against an isolated fixture (the Jest suite above); in the UI only call
   `GET …/html-status` / `GET …/html-consistency` (read-only). Do not run `html-recovery` against real pages unless a
   drift is reported and the user approves.
8. Publish screen: open the test draft in `/generator`, use Preview, confirm gate messages/status.
9. **STOP** — do not click Manual Publish / Save; no successful publish.

Status: steps 1–9 **not executed (blocked: no authenticated session)**; covered by mocked controller/service tests.

## 7. Verification

| Check | Result |
| --- | --- |
| New suites | `residualRisk.draftAssociation` 29, `residualRisk.lifecycleEventType` 38, `residualRisk.associationAudit` 19, `residualRisk.htmlRecovery` 20 → **106 / 106 pass** |
| Related existing suites | all pass: securityHardening ×5, Manual Publish combined (13), TB publish-gate controller (4), TB service (17), generatorDraft.service (11), recruitmentDraftBinding service/controller (8/3), recruitmentPageLink service/controller (14/6), lifecycle hardening (17), attach linkage (3), post-publish link (7), manual update (11), asset version (5) |
| Full Jest (`--runInBand`, 412 suites) | 53 failed suites / **75 failed** / 1 skipped / **8229 passed** — failing tests compared by exact title with the baseline: **0 new, 0 no longer failing** (`.tmp-template-builder/residual-risk-failing-{tests,suites}.txt`) |
| Test isolation | no repository writes; all blocked attempts are loopback Redis connections (pre-existing, modules opening Redis at require time) and the isolation suite's own probes |
| ESLint on all 44 changed/new JS files | **0 new problems**; 7 pre-existing findings remain, identical in the backup copies (`buildErr` unused; `no-useless-assignment` ×5 in `generatorDraft.controller`, `recruitmentPageLink.controller`, `recruitmentLifecycle.service`; one unused arg). `public/assets/js/generator.js` is lint-ignored by config; `node --check` passes |
| Local DB after work (read-only probe) | unchanged: 11 open drafts, 3 `automation_audit_log` rows, 7 active pages, events 17 active / 4 superseded |
| `generated/` | no file written since the task started |

**Existing tests changed (fixture / expected-call updates, no assertion weakened, no test skipped):**
- `securityHardening.manualPublish`, `generatorManualPublish.combinedExistingRecruitment`, `templateBuilder.publishGate.controller`:
  pipeline mocks gain the staging functions; "stop before commit" moved from `writeJobHtmlFile` to `stageJobHtmlFile`;
  no-side-effect checks extended to the new write functions; event mocks carry the real `recruitment_id` / `status`
  columns; one ordering assertion now also checks stage < COMMIT < replace. All original assertions kept.
- `securityHardening.draftBinding`: internal rebind without a reason is now refused (asserted), then succeeds with a
  reason; editorial attach asserts its audit row.
- `generatorDraft.service`, `recruitmentDraftBinding.service`, `recruitmentPageLink.service`: in-memory audit DB fake;
  expected repository calls include the transaction connection; audit rows asserted.
- `recruitmentDraftBinding.controller`, `recruitmentPageLink.controller`, `recruitmentLifecycle.hardening`,
  `templateBuilder.service`: expected calls include the exact audit context.
- `adminAssetCacheVersion`: pinned `generator.js` version/hash updated to `v=25` as that test prescribes.

## 8. Remaining risks / blockers

1. **Authenticated browser verification not run** — no logged-in session; needs the user to sign in (§6).
2. **Unaudited association paths:** review-queue item recruitment (`bindReviewItemRecruitment`), monitoring update
   link (`linkUpdate` / `unlinkUpdate`), bulk recruitment delete cleanup (`clearLinkagesByRecruitmentId`,
   `deleteEventsByRecruitmentId`), dormant runtime's direct `updateDraftLinkage`, and the editorial-review JSON store.
   They are internal/admin flows; extending the same audited transaction to them is the next step.
3. **Deployment dependency:** draft/page association changes now require `automation_audit_log`
   (migration `2026-07-20-amp4a2-enterprise-persistence.sql`); without it they fail closed with 503. Present locally;
   production state not checked (no access).
4. Rebinding a page or draft now needs a reason; the Recruitments UI page-link form and Review Center have no reason
   field yet (API accepts `reason`; Needs Matching uses `notes`). Users get a clear 409 meanwhile.
5. Post-commit lifecycle steps (incl. the audited page linkage) are still separate from the page transaction, as
   before; failures surface as `repairNeeded`.
6. The rename-after-commit window still exists by nature (file system ≠ MySQL); it is now detectable, reported and
   recoverable, not eliminated. An HTML write failure leaves a stale old-slug file when the slug changed (kept, not
   deleted).
7. Review Center Needs Matching still accepts a human-chosen `event_type` (validated against the vocabulary by Joi);
   this is a human classification step, not a publish field, and was left as is.
8. The Generator draft loader (`getDraftWithPublishContext`) still uses `resolveDraftRecruitmentId` for display, so an
   ambiguous legacy draft can show recruitment context in the UI; publishing it is refused with a clear message.
9. Concurrency is tested with mocks/fakes; no race was executed against the real database (it would write rows).

## 9. `.env`, automation flags, Auto-Publish

- `.env` SHA-256 before = after (`D24752A2…9058`); last write 2026-09-25. Content never printed or reported.
- Flags evaluated with the real `.env` (booleans only): `AUTO_PUBLISH_ENABLED=false`, `isAutoPublishBlocked()=true`,
  master / pipeline / auto-draft / scheduler / worker / cron / crawler / Telegram / gateway / monitoring all `false`;
  `AUTOMATION_SOURCE_MUTATIONS_ENABLED=true` (pre-existing code default, unchanged); editorial attachment `false`;
  `TEMPLATE_BUILDER_AI_ASSIST` and `LOCAL_AI_PROVIDER` unset.

## 10. Confirmations

- No successful Publish (manual or automatic). Controller tests are mocked; the authenticated browser steps stop
  before Publish and were not executed.
- No commit, push, deploy, release, stash, reset, checkout/restore or clean. HEAD unchanged `f80d753`.
- No production access or change; no SSH; no production migration; no migration of any kind was run.
- Git status 392 → **418** entries; the 26 new entries are exactly this work (15 `M` that were clean before:
  `generator/pipeline/generatePage.js`, `server/api/admin/page.routes.js`, draft-binding / page-link controllers,
  services and repositories, `postPublishRecruitmentLink.js`, `recruitmentEvent.repository.js`, 6 existing test files;
  11 new files). No pre-existing entry changed state; every edited WIP file differs from its backup only in the intended hunks.

### Files

New: `server/lib/recruitment/publishLifecycleGuard.js`, `server/services/associationAudit.service.js`,
`server/services/pageHtmlRecovery.service.js`, `server/controllers/admin/pageHtmlRecovery.controller.js`,
`server/validations/pageHtmlRecovery.validation.js`, `tests/residualRisk.{draftAssociation,lifecycleEventType,associationAudit,htmlRecovery}.test.js`,
`tests/helpers/associationAuditDbFake.js`, `tests/helpers/manualPublishHarness.js`,
`.tmp-template-builder/residual-risk-db-readonly-probe.js` (read-only), this report.

Modified: `server/controllers/admin/generator.controller.js`, `server/lib/recruitment/publishDraftGuard.js`,
`server/lib/recruitment/lifecycleAtomicPublish.js`, `server/lib/postPublishRecruitmentLink.js`,
`generator/pipeline/generatePage.js`, `server/services/generatorDraft.service.js`,
`server/repositories/generatorDraft.repository.js`, `server/services/recruitmentDraftBinding.service.js`,
`server/controllers/admin/recruitmentDraftBinding.controller.js`, `server/services/recruitmentPageLink.service.js`,
`server/repositories/recruitmentPageLink.repository.js`, `server/controllers/admin/recruitmentPageLink.controller.js`,
`server/repositories/recruitmentEvent.repository.js`, `server/services/recruitmentLifecycle.service.js`,
`server/controllers/admin/recruitmentReviewQueue.controller.js`, `server/controllers/admin/recruitment.controller.js`,
`server/controllers/admin/generatorDraft.controller.js`, `server/services/templateBuilder.service.js`,
`server/validations/admin.validation.js`, `server/api/admin/page.routes.js`, `public/assets/js/generator.js`,
`private/generator.html` (`v=24 → v=25` only), and the existing tests listed in §7.

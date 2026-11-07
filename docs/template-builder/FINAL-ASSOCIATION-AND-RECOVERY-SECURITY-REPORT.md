# Final association audit, rebind UX, browser verification and HTML recovery security

Date: 2026-10-18 · Repository `D:\sarkari-suchna-india` · branch `main` · HEAD `f80d753` (unchanged, nothing committed)

Local Windows workstation only. No SSH, production server, production database, deployment, commit, push,
stash, reset, checkout/restore or clean. No `.env` change, no AI provider / Ollama call, no automation /
scheduler / worker / Telegram activation, no migration or bootstrap command, and **no Publish** (manual,
automatic, browser or API).

Follows `RESIDUAL-RISK-HARDENING-REPORT.md` (Risks A, B, D fixed; Risk C fixed for draft and page
association only).

## 1. Initial state and WIP preservation

- HEAD `f80d753bcd48c00d922a72a26fadcd1023ca8866`, `git status --porcelain` = **418** entries (same as the end of the
  previous report), no stash. Tracked files 1623, untracked 1372.
- `.env` SHA-256 before work: `D24752A2…9058`, last write 2026-09-25 (content never displayed).
- Automation flags (code helpers with the real `.env`, booleans only): pipeline / auto-draft / auto-publish /
  Telegram / crawler / gateway / monitoring / scheduler / worker / cron / master all `false`,
  `isAutomationDormant()=true`, `isAutoPublishBlocked()=true`, `AUTOMATION_SOURCE_MUTATIONS_ENABLED=true`
  (pre-existing code default), `ADMIN_DEV_AUTO_LOGIN=0`.
- New, unique backup folder (no earlier backup touched):
  `D:\ssi-template-builder\final-association-recovery-initial-20261018-130156\`
  - `HEAD.txt`, `branch.txt`, `git-status-porcelain.txt`, `git-diff-stat.txt`, `tracked-files.txt`, `untracked-files.txt`, `env-sha256.txt`
  - `generated-sha256-before.txt` (68 files), `db-snapshot-before.json` (read-only counts + CRC checksums of every association column)
  - `files\…` — copy of every file before I edited it (WIP and clean) + `files\SHA256SUMS.txt` (hash + git state)
  - `pre-existing-diff-of-target-files.patch` — your existing diff of the WIP target files
  - `this-task-changes.patch` — exact diff of this task (backup copy → current) for the 30 changed files
  - `git-status-after.txt`, `SHA256SUMS-after.txt`, `generated-sha256-after.txt`, `db-snapshot-after.json`
- **One preservation slip, repaired:** `tests/conversionFailurePolicy.test.js` (untracked WIP) was edited before its
  backup was taken. Its pre-edit content was reconstructed by removing exactly this task's six hunks
  (`.tmp-template-builder/final-reconstruct-conversionFailurePolicy.js`; it fails if any hunk is not found) and stored as
  `files\tests\conversionFailurePolicy.test.js` (SHA-256 `DDE4CB99…CF69`, marked RECONSTRUCTED in `SHA256SUMS.txt`). No
  earlier copy existed to cross-check. Every other file was backed up before its first edit.

## 2. Risk C — association inventory

Conventions reused: `automation_audit_log` via `server/services/associationAudit.service.js`
(`runAuditedAssociationChange` = audit-table check → transaction → locked re-read + mutation + audit `INSERT` on the
same connection → commit; any error rolls back; 4xx refusals recorded best-effort as `association_change_rejected`
with ids and error code only). No new audit framework, table or migration; no historical rows fabricated.

Changes to the shared rules:
- Actor comes only from `req.user` (`auditContextFromRequest`) or an explicitly named system workflow
  (`system:<workflow>`). **Missing actor now fails closed everywhere** (500 `association_audit_actor_missing`, before any
  transaction). `bindDraftRecruitmentLinkage` no longer falls back to `system:unattributed`.
- Over HTTP, body fields named `actor` / `audit` are rejected by the routes' Joi schemas (400); controllers ignore them anyway.
- A rebind (entity already bound to recruitment A moved to B) needs a reason of ≥ 10 characters after trimming.

Legend: **FT** = fixed and tested · **FN** = fixed, not executable here (dormant runtime / real MySQL) · **U** = still unresolved.

| Route → Controller → Service | Repository / SQL | Association mutation | Audit write | Transaction boundary | Tests | Status |
| --- | --- | --- | --- | --- | --- | --- |
| **B1** `POST /api/admin/recruitment-review-queue/:id/resolve-matching` → `resolveNeedsMatchingHandler` → `recruitmentLifecycle.resolveNeedsMatching` → `applyParentToDraftAndReview` | `generatorDraft.updateDraftLinkage`, `recruitmentReview.bindRecruitmentId` (`UPDATE recruitment_review_queue SET recruitment_id, recruitment_event_id`), `recruitmentUpdateLink.setUpdateLinkage` | draft, review item and monitored update → recruitment + event | one row per entity: `draft.recruitment.*`, `review_item.recruitment.bind / rebind / event_change`, `update.recruitment.link / rebind`; reason = notes | each binding atomic with its audit row. **All refusals (frozen / published item, reason missing for any of the three) are checked before any event, recruitment or link is created.** Binding errors are no longer swallowed in this human flow: the error is returned and the item is not marked resolved | `finalAssociation.reviewAndUpdateLinks` (attach / create_parent pre-checks, propagation, actor + reason passed to all three), `recruitmentLifecycleAttachLinkage`, `residualRisk.associationAudit` | FT |
| **B1** Review item binding service `bindReviewItemRecruitment(id, rid, eid, audit)` (callers: Needs Matching, dormant strong-match) | `bindRecruitmentId(…, conn)`, new `findByIdForUpdate(conn)` | review item → recruitment / event | `review_item.recruitment.*` with previous / next, reason, actor, request id, timestamp | locked re-read + UPDATE + audit in one transaction; audit failure rolls back. New checks: strict id parsing (400), recruitment exists (404), event belongs to recruitment (409), frozen / published refused (409), changing recruitment without event clears the old event, unchanged = no write / no audit | 19 tests in `finalAssociation.reviewAndUpdateLinks` | FT |
| **B1** Review item created already bound: `saveReviewItem({ audit })` — `POST …/ensure-from-update` (derived from the update's canonical link), Manual Update, Template Builder create-draft, dormant runtime | `create(row, conn)` | new item with `recruitment_id` | `review_item.recruitment.create_bound` | INSERT + audit in one transaction (audit failure → no item). Unbound (observation-only) items write **no** association audit row | `finalAssociation.reviewAndUpdateLinks` | FT (dormant runtime caller: FN) |
| **B1** Review item → draft link (automation retry) `linkReviewItemDraft` ← `productionRuntime.refreshReusedReview` | `updateProcessorOutput(…, { conn })` (`processor_output.draftId`) | review item → draft | `review_item.draft.link` (system actor) | new link re-checked on the locked row (other draft linked meanwhile → 409, rolled back); no actor → fails closed; refreshing the already-linked draft is not an association change (no audit row) | `finalAssociation.reviewAndUpdateLinks`, `conversionFailurePolicy` (fixtures updated) | FT (service) / FN (runtime) |
| **B2** Monitored update link `linkUpdate / unlinkUpdate(input, audit)` (callers: Needs Matching, dormant strong-match; no HTTP route exposes them directly) | `setUpdateLinkage / clearUpdateLinkage(…, conn)`, new `findUpdateLinkageByIdForUpdate` | `updates.recruitment_id / recruitment_event_id` | `update.recruitment.link / rebind / event_change / unlink` | locked re-read + UPDATE + audit; rebind needs reason; no actor fails closed; unlinking an unlinked update writes nothing | `finalAssociation.reviewAndUpdateLinks`, `recruitmentUpdateLink.service` (fixtures updated) | FT |
| **B2** Monitoring detection (`siteChecker`, `insertDetectedUpdate`, runtime `resolveRecruitmentRecord`) | `INSERT INTO updates (site_id, title, link, …)` — no linkage columns | none: candidates / match level are stored only in the review item's payload (observation) | none (correctly — no relationship changes) | n/a | static inventory test | reviewed, no change needed |
| **B3** `POST /api/admin/recruitments/bulk` (`action:"delete"`) → `bulkRecruitmentsHandler` → `recruitmentBulk.executeBulk` → new `deleteRecruitmentAudited` | `findRecruitmentByIdForUpdate`, new `lockDependentLinkIds` (`SELECT id … FOR UPDATE` on events, pages, drafts, review items, updates), `deleteEventsByRecruitmentId(conn)`, `clearLinkagesByRecruitmentId(conn)` (pages), new updates `clearLinkagesByRecruitmentId(conn)`, `deleteRecruitmentById(conn)`; drafts / review items detach via `ON DELETE SET NULL` | removes the recruitment, its events, and every page / draft / review / update link to it | one `recruitment.delete` row: affected ids per kind (counts; lists capped at 200), effects, optional reason, actor — ids only, no titles or content | **was** four separate autocommits with swallowed errors (events could be deleted while the recruitment delete failed). **Now** one transaction per recruitment; audit failure rolls everything back; JSON side stores (assignment, editorial review, shared preview) cleaned only after commit. No actor → whole batch refused. DB error text no longer returned per item | `finalAssociation.bulkDeleteAndRuntime` (mocked; **no real delete was run**) | FT (logic) / FN (real MySQL FK behaviour) |
| **B3** `DELETE /api/admin/recruitment-events/:id` → `deleteRecruitmentEventHandler` → `recruitmentEvent.deleteRecruitmentEvent(id, audit)` | locked event read, `lockEventDependentLinkIds`, new `clearEventLinkage(conn)` (updates had no FK → dangling), `deleteRecruitmentEvent(id, conn)`; drafts / pages / review items via `SET NULL` FKs | removes an event and its links | `recruitment_event.delete` with affected ids | one transaction, rollback on audit failure, no actor fails closed | `finalAssociation.bulkDeleteAndRuntime`, `recruitmentEvent.service/controller` (fixtures updated) | FT |
| **B3** `PUT /api/admin/recruitment-events/:id` | `updateRecruitmentEvent` (`SET recruitment_id = ?`) | moving an event would carry its drafts / pages / review items | — | Joi already strips `recruitment_id`; the service now also refuses a move (409 `recruitment_event_move_not_allowed`) | `finalAssociation.bulkDeleteAndRuntime` | FT |
| **B4** Dormant runtime draft binding (`productionRuntime.persistDraft`) | **was** direct `generatorDraftRepository.updateDraftLinkage` (unaudited, could move a draft A → B) | draft → recruitment | **now** `bindDraftRecruitmentLinkage(…, systemAuditContext("production_runtime.draft_binding"))`; no reason → a draft bound elsewhere is never moved (refusal recorded) | audited transaction | static + service tests | FN (runtime not executed) |
| **B4** Dormant strong-match `persistStrongMatchLinkage({ audit })` | update link, draft bind, review bind | as above | system actor `production_runtime.strong_match`; any supplied reason is stripped, so rebinds are refused | each audited | `finalAssociation.bulkDeleteAndRuntime` | FN (runtime not executed) |
| Static inventory | every `UPDATE … SET recruitment_id / recruitment_event_id / draft_id / update_id` in `server/` | — | — | test fails if a new association write appears or a repository writer gains an unaudited caller | `finalAssociation.bulkDeleteAndRuntime` | FT |
| Previous work (unchanged, still green) | draft save / draft-binding attach / detach / replace / page link / Manual Update / TB / publish finalize | — | — | — | `residualRisk.*`, `securityHardening.*` | FT |
| Editorial-review JSON store, ops-metadata assignment, shared preview | JSON files | recruitment-keyed records | activity log only | not transactional with MySQL by nature | — | **U** (file stores; cleaned after commit) |
| Uncertain matches | runtime binds only on `canAutoAttach(matchLevel)` + `PERSISTENCE_DECISIONS.ATTACH`; everything else → `needs_matching` for a human | — | — | — | existing `documentIntelligence.*`, `packageAMP4B.*` | reviewed, unchanged |

Publish gates: none of the above publishes. Monitoring data reaches a page only through a human-reviewed draft and
Manual Publish (unchanged gates: `publishDraftGuard`, `publishLifecycleGuard`, Auto-Publish hard-locked).

## 3. Rebind UX — reason field

The legitimate rebind workflow in the UI is the **Recruitments → Page linkage** form (moving a page owned by recruitment
A to the selected recruitment B). Draft-binding attach refuses drafts bound elsewhere (never a rebind); the Review Center
Needs Matching flow already uses its Notes field as the reason (now required for review-item and update rebinds too).

`private/admin-recruitments.html` (css `v=16→17`, js `v=17→18`), `public/assets/js/admin-recruitment-operations.js`,
`public/assets/css/admin/recruitment-operations.css`:
- Field **"Reason for changing recruitment association"** (textarea, `maxlength=500`), help text next to it: required
  when the page is linked to another recruitment, ≥ 10 characters, start/end spaces not counted, saved in the audit log
  with the admin account. "(required for this page)" marker and `aria-required` appear when Validate or Attach detects
  a rebind; error slot with `role="alert"`, `aria-invalid` on the field.
- Attach re-reads the page's current link right before submitting, trims the reason, blocks a rebind with a reason
  < 10 characters (field error, focus), and always sends a non-empty reason. Server refusals
  `association_reason_required` / `association_reason_invalid` are shown on the field with the server's message; slug,
  event and reason are kept (the form is reset only on success). Other errors show the server's safe message.
- `api()` keeps the response `code`; the central error handler now includes lowercase application codes for 4xx only
  (never `ER_*`, `ENOENT` or 5xx codes). The reason row spans the grid; the form is already single-column on small screens.
- Server side unchanged in strength: Joi trims, the audited `linkPage` requires ≥ 10 after trimming; ordinary draft save
  and Manual Update cannot change association fields; no alternate endpoint was added.

Regression tests (`tests/finalRebindReason.test.js`, 17, all pass): missing, whitespace-only, < 10 characters
rejected; exactly 10 accepted; audit row holds the trimmed reason and `req.user` actor (body actor → 400 over HTTP,
ignored by the controller); audit failure rolls back; generic draft save cannot rebind; no actor fails closed; refusal
leaves the association unchanged and is recorded; unbound link and same-recruitment event change still work; UI source
checks. **The UI behaviour itself was not exercised in a browser** (see §7; no jsdom in the project).

## 4. HTML endpoint authentication / authorization

Traced chain: `app.use("/api/admin", auth.routes)` (login, csrf-token, refresh only) → `app.use("/api/admin",
protected.routes)` → `verifyToken` (layer 0) → CSRF (`csurf`, cookie double-submit) → rate limiter →
`page.routes` → route-level `validateSlugParam` / Joi → controller.

- `GET /pages/html-consistency`, `GET /pages/:slug/html-status`: read-only; `POST /pages/:slug/html-recovery`:
  `adminSensitiveLimiter`, slug check, Joi `{ confirm: true, expectedContentSha256? }` (`.unknown(false)` → a client
  `path`, `filename`, `dir` or `slug` key is a 400). No GET/HEAD recovery route; consistency is registered before
  `/pages/:slug`.
- Unauthenticated / forged token → 401 JSON `Unauthorized` for all three endpoints and for GET/HEAD on the recovery URL
  (supertest on the real app, and live on the dev server from the browser for the two GETs); the recovery service is
  never reached.
- **Authorization model:** the JWT carries only `username` + session id; every signed-in admin is the single admin role and
  there is no per-page ownership. "Authenticated but unauthorized" and object-level authorization therefore do not exist
  as separate states in this application; I did not invent roles. Recorded as a remaining risk.
- CSRF stays in force for POST; status/consistency perform no writes (recovery reads only `findRowBySlug`).

## 5. Filesystem / path safety

Fixed:
- **Client-cased slug used as file name (recovery).** `pages.slug` is `utf8mb4_unicode_ci` (case-insensitive, verified
  read-only), so `…/SSC-CGL-2026/html-recovery` found the row `ssc-cgl-2026` but wrote `SSC-CGL-2026.html` — a second
  public URL on a case-sensitive (Linux) server. Status, recovery and scan now build the path only from the stored
  row's slug, require it to be a safe single file name inside the jobs directory (else 409 `page_slug_unsafe`, nothing
  read or written), and refuse Windows device names (`con`, `nul`, `com1`, …).
- **Same defect in Manual Publish (existing page).** `slug` was the request's `oldSlug` text and
  `removeOldJobFile(oldSlug, slug)` deleted `${oldSlug}.html` whenever the strings differed — on a case-insensitive file
  system that is the live file just written. Now `slug` = stored row slug, old-file removal compares case-insensitively
  and ignores unsafe names (`generator.controller.js`, `generatePage.js`; tested with the publish harness, all mocked).
- Status checks use `lstat` first: a symlink, directory or other non-file at the target is reported as stale and never
  followed (nothing outside the jobs directory is read). Atomic replace uses `rename`, which replaces a link entry
  rather than writing through it.
- `stageJobHtmlFile` refuses any slug that is not a safe single file name or whose final / temp path would leave the
  target directory (defence in depth; HTTP `pageUrl` was already restricted by Joi).
- Error responses: only deliberate service refusals return their message; unexpected file-system / database errors
  return a generic message (`page_html_status_failed`, `page_html_consistency_failed`, `page_html_recovery_failed`) and
  are logged server-side. Same rule added to the Review Center controller and to bulk-action per-item reasons.

Verified unchanged: temp files are `.{slug}.{pid}-{random}.tmp` with `wx` in the same directory, never served
(`express.static` ignores dotfiles; the `/:slug` route only serves `{slug}.html`); recovery writes only from the committed
row, never touches the DB, never runs the publish pipeline or lifecycle code (static dependency test), never deletes files.

Not executable here: a real symlink test — creating symlinks on this machine fails with `EPERM`; covered with an
injected `lstat` result.

## 6. Recovery failure injection and retry (real file system, per-test temp dir)

| Case | Result |
| --- | --- |
| Temp-file write failure (`ENOSPC` injected) | 500 `page_html_recovery_failed`, message without paths, live file unchanged, no temp left; retry succeeds |
| Rename failure (directory at target) | 500, old target intact, temp removed; after the fix recovery succeeds; repeated recovery is a no-op |
| Missing page / malformed SHA pin | 404 `page_not_found` / 400 `invalid_content_sha256`, nothing written |
| Traversal / encoded / separator / device-name slugs (route and service) | rejected before any lookup or file access |
| Unsafe stored slug | 409 `page_slug_unsafe`, nothing read or written, scan counts it |
| Differently-cased request slug | only the stored slug's file is written / read |
| Previous suite (`residualRisk.htmlRecovery`, 20) | still green: post-commit rename failure is never a success, version pin, idempotency, converging retry |

## 7. Browser verification

- Local server: user-started nodemon `server/server.js`, listening on `0.0.0.0:3000` per the existing configuration
  ("Network binding enabled for LAN access"); MySQL reachable, Redis absent, scheduler dormant. It restarted itself on
  my file edits. I used `localhost` only and changed no configuration.
- Steps executed: listed tabs (two existing tabs left untouched); opened a new background tab at
  `http://localhost:3000/admin/recruitments` → redirected to **`/login`: no authenticated session**. Then, from that
  page, three read-only GETs (`html-consistency`, `html-status`, `page-linkages/page`) → all **401** with a generic body;
  fetched the public assets `admin-recruitment-operations.js?v=18` and `recruitment-operations.css?v=17` → 200 and they
  contain the new reason logic and styles.
- **Blocked:** checklist steps 2–9 (Review Center / Recruitments association UI, reason field visibility and client
  validation, read-only HTML status UI, recovery-control visibility, error-message check). No credentials were requested
  or entered, no dev auto-login, no bypass. Publish was never clicked or called.
- **How to unblock safely:** sign in yourself at `http://localhost:3000/login` in the Cursor browser tab I left open, then
  ask me to continue. I would then: open `/admin/recruitments`, pick a recruitment, type the slug of a page linked to a
  *different* recruitment, press Validate, confirm the "(required for this page)" marker, press Attach with an empty and a
  9-character reason and confirm the field errors **without any request being sent** — and stop there (no real rebind,
  no recovery POST, no Publish).

## 8. Tests

- New suites (all pass): `finalAssociation.reviewAndUpdateLinks` 37, `finalAssociation.bulkDeleteAndRuntime` 17,
  `finalRebindReason` 17, `finalHtmlRecovery.endpoints` 11, `finalHtmlRecovery.pathSafety` 45 → **127 / 127**.
- Existing tests changed (fixtures / expected call shapes only; no assertion removed or weakened, nothing skipped):
  `recruitmentUpdateLink.service` (audit fake, actor passed, connection argument; unlink test now seeds a linked update
  so the clear is meaningful), `recruitmentEvent.service` / `.controller` (audit fake, actor argument),
  `conversionFailurePolicy` (audit fake, locked-read method, system actor for the two direct new-link calls),
  `recruitmentsIa.simplification` (pinned asset versions `v=17` / `v=18`).
- Full Jest (`--runInBand`, 417 suites): **53 failed suites / 75 failed tests / 1 skipped / 8356 passed** —
  compared by exact title with the recorded baseline: **0 new failures, 0 no longer failing**
  (`.tmp-template-builder/final-association-failing-{tests,suites}.txt`, `final-association-jest.json`).
- ESLint on the 33 changed / new JS files: 13 findings, all present identically in the pre-edit backups (0 new);
  `admin-recruitment-operations.js` is lint-ignored by config and passes `node --check`.

## 9. Files

New: `tests/finalAssociation.reviewAndUpdateLinks.test.js`, `tests/finalAssociation.bulkDeleteAndRuntime.test.js`,
`tests/finalRebindReason.test.js`, `tests/finalHtmlRecovery.endpoints.test.js`, `tests/finalHtmlRecovery.pathSafety.test.js`,
this report, and read-only helpers in `.tmp-template-builder/` (`final-association-db-readonly-snapshot.js`,
`final-pages-schema-readonly.js`, `final-association-compare-jest.js`, `final-reconstruct-conversionFailurePolicy.js`).

Modified (backup in `files\`, exact diff in `this-task-changes.patch`):
- Review queue: `server/repositories/recruitmentReview.repository.js` (connection-aware reads/writes, locked read),
  `server/services/recruitmentReview.service.js` (audited bind, audited bound creation, audited draft link,
  `assertReviewItemBindable`), `server/controllers/admin/recruitmentReviewQueue.controller.js` (actor for
  open-from-update, safe errors).
- Update links: `server/repositories/recruitmentUpdateLink.repository.js`, `server/services/recruitmentUpdateLink.service.js`.
- Lifecycle / runtime: `server/services/recruitmentLifecycle.service.js` (pre-checks, propagation, audit context through
  every binding), `server/lib/recruitment/productionRuntime/index.js` (no direct linkage write; system actors),
  `server/services/generatorDraft.service.js` (fail closed without actor), `server/services/templateBuilder.service.js`
  (actor for the review item it creates).
- Deletes: `server/services/recruitmentBulk.service.js`, `server/controllers/admin/adminProductivity.controller.js`,
  `server/repositories/recruitment.repository.js`, `server/repositories/recruitmentEvent.repository.js`,
  `server/repositories/recruitmentPageLink.repository.js`, `server/services/recruitmentEvent.service.js`,
  `server/controllers/admin/recruitmentEvent.controller.js`, `server/validations/admin.validation.js` (optional bulk `reason`).
- HTML / files: `server/services/pageHtmlRecovery.service.js`, `server/controllers/admin/pageHtmlRecovery.controller.js`,
  `generator/pipeline/generatePage.js`, `server/controllers/admin/generator.controller.js` (stored slug for existing pages).
- Errors: `server/middleware/errorHandler.middleware.js` (safe 4xx code).
- UI: `private/admin-recruitments.html`, `public/assets/js/admin-recruitment-operations.js`,
  `public/assets/css/admin/recruitment-operations.css`.
- Tests listed in §8.

## 10. Remaining risks and deployment prerequisites

1. **Authenticated browser verification not run** (no session). Unblock as in §7.
2. **Dev server exposure:** it listens on `0.0.0.0:3000` and Windows Firewall has enabled inbound **Allow** rules for
   `node.exe` on the **Public** profile, so it may be reachable from untrusted networks. Not changed (your configuration);
   consider removing those rules or binding the dev server to `127.0.0.1`.
3. **Single admin role:** no role / permission or per-page object authorization exists for any admin route, including
   recovery. Any signed-in admin can recover any page's HTML or rebind any association (audited).
4. **Needs Matching is not one transaction across draft, review item and update:** each binding is atomic with its audit
   row and all refusals are checked first, but an infrastructure failure between bindings can leave a partial attach.
   It is reported (not marked resolved) and a retry converges (unchanged bindings are no-ops; events are reused).
   The event created by `persistTypedEvent` stays outside these transactions, as before.
5. **Bulk delete stays a hard delete** (the established action; no soft-delete design exists for recruitments). It is
   now atomic and audited; real MySQL `SET NULL` / `RESTRICT` behaviour was verified only from `information_schema`
   (read-only), not by executing a delete.
6. Review items can still be created bound without an audit context by an internal caller that omits `audit`
   (all current callers pass one); the three local harness scripts `tests/*.local.js` call
   `bindDraftRecruitmentLinkage` without an actor and will now fail closed if run.
7. Dormant runtime changes (audited bindings, review/draft link) are tested with mocks only; the runtime was not executed.
8. JSON side stores (editorial review, assignments, shared previews) are not transactional with MySQL.
9. **Deployment prerequisites:** `automation_audit_log` must exist (migration `2026-07-20-amp4a2-enterprise-persistence.sql`);
   without it every association change and recruitment / event delete now fails closed with 503. Production state not
   checked (no access). Admins need to know rebinds require a reason (UI explains it).

## 11. Explicit confirmations

- No successful Publish, manual or automatic, through the UI or the API; no real rebind, bulk delete, cleanup or
  recovery against existing content.
- No commit, push, deployment, release, stash, reset, checkout/restore or clean. HEAD `f80d753` unchanged.
- No production access or change, no SSH, no migration or bootstrap command.
- `.env` SHA-256 before = after (`D24752A2…9058`, last write 2026-09-25); content never displayed.
- Automation and Auto-Publish still OFF / hard-locked (same flag values as §1 after the work).
- Git status 418 → **433**: no pre-existing entry changed state; the 15 new entries are exactly this work (7 previously
  clean files now `M`: `adminProductivity.controller`, `recruitmentEvent.controller`, `errorHandler.middleware`,
  `recruitmentUpdateLink.repository`, `recruitmentBulk.service`, `recruitmentEvent.service`, `recruitmentUpdateLink.service`;
  3 previously clean tests now `M`; 5 new test files). All other edits are inside files that already had WIP, limited to
  the hunks in `this-task-changes.patch`.
- `generated/`: 68 files, hashes and timestamps identical before / after. Local DB: row counts and CRC checksums of every
  association column in `generator_drafts`, `pages`, `recruitments`, `recruitment_events`, `recruitment_review_queue`,
  `updates`, `automation_audit_log` identical before / after (read-only snapshot).

---

## FIXED AND TESTED

- Review item ↔ recruitment binding: audited, atomic, fail-closed actor, strict validation, ownership / frozen /
  published checks, rebind reason, rejected attempts recorded.
- Review items created already bound: creation + audit in one transaction (all current callers pass an actor).
- Review item → draft link: new links audited under a locked re-check; fail closed without actor.
- Monitored update link / unlink: audited, atomic, rebind reason, fail closed; detection itself correctly writes no audit.
- Needs Matching attach / create parent: every refusal before anything is created; failures reported, not marked resolved.
- Bulk recruitment delete: one transaction per recruitment with an ids-only audit row; rollback on audit failure;
  side stores cleaned after commit; DB error text not returned.
- Single event delete audited and atomic; moving an event to another recruitment refused.
- Draft binding without actor fails closed; static inventory test guards every association SQL write and its callers.
- Rebind reason field (UI + unchanged server rule), ten required regression cases plus UI source checks.
- HTML endpoints: auth before routing, CSRF, GET-only checks, POST-only recovery, strict body.
- Path safety: stored-slug file names (recovery and Manual Publish), unsafe / device names refused, no symlink following,
  stage guard, case-safe old-file removal, no path / SQL leakage in errors.
- Full suite equals the baseline exactly (75 / 53); 127 new tests pass; 0 new lint findings.

## FIXED BUT NOT VERIFIED

- Dormant production runtime paths (draft binding, strong-match linkage, review creation, review → draft link):
  changed and unit-tested with mocks; the runtime was not executed (automation OFF).
- Bulk / event delete against real MySQL foreign keys (no destructive operation was run).
- Rebind reason UI behaviour in a real browser (blocked: no session); verified by source tests and by the live server
  serving the new assets.
- Symlink at the recovery target (OS refused symlink creation here); covered with an injected `lstat`.

## REMAINING RISKS / BLOCKERS

- Authenticated browser checklist blocked until you sign in manually at `http://localhost:3000/login`.
- Dev server on `0.0.0.0:3000` with Public-profile inbound Allow rules for `node.exe`.
- No role / object-level authorization model for admin routes.
- Needs Matching bindings are atomic per entity, not across all three; event creation outside the transaction.
- Hard-delete policy unchanged; JSON side stores not transactional.
- Production must have `automation_audit_log` before deploying, or association changes and deletes fail closed (503).

## PRESERVATION AND SAFETY CHECK

- Backup: `D:\ssi-template-builder\final-association-recovery-initial-20261018-130156\` (47 file copies, checksums,
  pre-existing diff, this-task patch, before/after git status, generated hashes and DB snapshots). One file
  (`tests/conversionFailurePolicy.test.js`) was backed up by exact reconstruction after its first edit — see §1.
- HEAD unchanged, nothing committed / pushed / deployed, no stash / reset / clean / restore.
- `.env` unchanged; automation and Auto-Publish OFF and hard-locked.
- No Publish, rebind, delete or recovery against real content; `generated/` and every DB association checksum unchanged.

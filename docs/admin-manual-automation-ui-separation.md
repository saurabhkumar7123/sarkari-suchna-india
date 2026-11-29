# Admin UI: Manual Workbench / Automation Center / Shared Workspace

One backend, three UI areas. No screen, publish path or review queue was duplicated; every sidebar
link is an existing route. UI grouping is presentation only — it is **not** an authorization
boundary (all `/api/admin` routes share one auth / CSRF / rate-limit layer and there is no RBAC).

## Navigation (`public/assets/js/admin-nav.js`, version 33)

| Area | Item | Route |
|---|---|---|
| Manual Workbench | New Extraction · नया PDF जोड़ें | `/admin/template-builder#process` |
| | My Drafts · मेरे Drafts | `/generator#drafts` |
| | Preview & Publish | `/generator` (the only Manual Publish screen) |
| Automation Center (DORMANT) | Status & Safety | `/admin/automation-control-center` (+ `/controls`) |
| | Official Sources | `/admin/monitoring` |
| | Monitoring Activity | `/admin/monitoring/activity` |
| | Detected Changes | `/admin/monitoring/updates` |
| | Matching & Proposals | Review Center filter `?status=needs_matching&origin=automation` |
| | Health & Diagnostics | `/admin/automation-control-center/health` (+ logs, queue, insights, read-only snapshots) |
| Shared Workspace | Review Center, Recruitments, Published Pages, Editorial Review, Extraction Templates (`/admin/template-builder`), Draft Templates, Identity & Stage Rules (`/admin/automation-rules`, formerly "Matching Rules"), Media Library, Trash | existing routes |
| Audit & System | Activity, SEO Diagnostics, Homepage Management, Sessions | existing routes |

`admin-shell.js` highlights links with two opt-in attributes: `data-nav-hashes` (hash prefixes) and
`data-nav-paths` (extra exact paths). The active link's area is written to `body[data-admin-area]`
and shown as the page eyebrow (page-managed eyebrows with an `id`, e.g. Template Builder
breadcrumbs, are left alone and get a separate tag).

## Automation control operation

`/admin/automation-control-center/controls` is the operator activation UI. Its control flags and
Master execution permission are persisted in the control-plane and master JSON files (override the
locations with `AUTOMATION_CONTROL_PLANE_PATH` and `AUTOMATION_MASTER_CONTROL_PATH`). Once a master
file exists it is authoritative across processes; `AUTOMATION_MASTER_ENABLED` is only a bootstrap
fallback. `AUTOMATION_FORCE_DISABLE_MASTER=true` is the explicit environment-level force-OFF.

Controls stay OFF until an Admin explicitly confirms each change. Turn on Master first, then follow
the dependency badges: Monitoring → Scheduler → LIVE Crawler → Worker → Recruitment Pipeline → AI
Draft. Notification Gateway and Telegram require each other in that order, plus configured server
credentials. The UI shows effective status and provides collapsible Hindi steps per control.
Auto-Publish stays LOCKED/OFF; there is no Telegram test-send or scheduler test run from the page.

The scheduler rechecks persisted flags while the server is running and uses the Redis leader lock;
its normal startup reconciliation is within five seconds. The Worker flag authorizes the separate
PM2 `worker` process but does not start/restart that process. The default JSON stores are appropriate
when all web and worker processes share one host/volume. Multi-host deployments need a shared
filesystem for both control files or a distributed database/Redis-backed control store; independent
host-local files are not a cross-host control plane.

## Origin (Review Center and My Drafts)

`server/lib/recruitment/contentOrigin.js` reads origin only from recorded evidence:

- Review item: `processor_output.origin` = `template_builder` → Manual · Template Builder
  (`raw_notice.origin` counts only when `processor_output` records no origin); `processor_output.origin`
  = `manual` → Manual · Manual Update; `update_id` set (rows in `updates` are written only by
  monitoring) → Monitoring; a manual marker **and** `update_id` (conflicting evidence) → **Unknown
  origin**; otherwise Unknown origin. `raw_notice` of a monitoring row is fetched notice data, so it
  never makes a monitoring row manual. The SQL filter (`reviewOriginWhereSql`) is the exact twin
  (verified on MySQL).
- Draft: `templateExtraction` (server-owned) → Template Builder; `origin = manual_update` → Manual
  Update; `updateId` or an automation-only `draftSource` → Monitoring; `unverified_legacy_convert` →
  Generator (AI convert); otherwise **Unknown origin**. A plain Generator save records nothing, so it
  shows as Unknown origin rather than being guessed as manual. `origin`, `updateId`, `update_id` and
  `draftSource` are recorded by server workflows only: a client save (`POST /generator-drafts`) can
  neither add, change nor drop them (`CLIENT_LOCKED_PROVENANCE_KEYS`).
- Origin is display data. The only origin-dependent rule is the approval gate below, and it reads the
  `update_id` column, never a payload field.

`GET /api/admin/recruitment-review-queue?origin=manual|automation|unknown` is an additive,
optional, server-side filter (the list is paginated, so client-side filtering would be incomplete).
Without `origin` the query is unchanged. Rows in list/detail responses carry an additive `origin`
object.

## Publish readiness (read-only)

`GET /api/admin/generator-drafts/:id/publish-readiness` → `services/publishReadiness.service.js`.
It runs the existing guards on the **saved** draft: `evaluateDraftForPublish`,
`evaluateDraftReviewState`, `resolvePublishLifecycle`, `evaluateSamePagePublishGuard` (with the
canonical slug), `buildPublishPreview` (date/link conflicts) and
`evaluateRejectedContentForPublish`. Results: `pass`, `blocked`, `needs_human`, `not_checked`,
`not_applicable`; overall `blocked`, `needs_human_review`, `not_checked` or
`ready_by_checked_gates` (never "ready"). Request-dependent checks (editor text and form fields,
target page / slug, re-checks under the draft lock, page build) are always listed as not checked.
It writes nothing and `POST /api/admin/pages` stays authoritative. `approval.requiredByServer` is
`true` when a linked open review item comes from monitoring. The panel shows an **Unsaved edits**
banner as soon as the editor changes after a check, and re-checks automatically after Save draft
(`generator:draft-saved` event); every result is labelled preliminary, not a publish guarantee.

## Review lifecycle and Manual Publish

`publishReviewGuard.evaluateReviewRowsForPublish` (run before the publish transaction and again under
the draft row lock):

| Linked open review item | Manual Publish |
|---|---|
| Rejected, Frozen, Needs Matching (any origin) | refused (409) |
| Monitoring (`update_id` set) and not Approved — pending, under review, any other status | refused, `review_item_not_approved` |
| Monitoring and Approved | review gate passes; every other gate still runs |
| Manual / unknown origin without `update_id` — pending, under review, approved | review gate passes (unchanged) |
| Published (history) | ignored |

Approve is a precondition for monitoring content, never a publish authorization: it writes no page,
Manual Publish still needs the explicit click + confirm and all other gates. Content no person has
looked at (monitoring) cannot reach a public page without a recorded human decision; manual content
is created and checked by the person publishing it. Requiring Approve for manual items too would be a
policy change (one line in the guard) and is not made here.

## Automation provenance

`server/lib/recruitment/automationProvenance.js`: production-runtime entry points
(`runProductionDetectionPipeline`, `persistDraft`, `persistReviewQueue`) run inside an async
automation scope, and `automationAuditContext` carries a Symbol marker no request can produce.
`associationAudit.isAutomationContext` trusts only these; the old actor-name / `automation:true`
checks remain as extra refusals. Any recruitment attach reached from automation is refused (403)
whatever audit context is passed. A signed-in user named `system:…` is recorded as `user:system:…`.

## Source changes and `AUTOMATION_SOURCE_MUTATIONS_ENABLED`

Enforced (`services/updates/sourceMutationGuard.js`, default `true` = unchanged behaviour). When
`false`, create / edit / enable / re-activate / delete of a monitoring source and monitoring-rule saves
are refused with 403 `source_mutations_locked` — inside `updates.repository` (`createSite`,
`updateSite`, `restoreSite`), `sourceDeletion.service`, `writeMonitoringRule`, and again at the start
of every route handler before any robots / verification fetch. **Disable always works.** A source
created inactive is inserted with `is_active = 0` in one INSERT (it was inserted active, then disabled).

Legacy `/api/admin/sites`: same activation checks as the Official Source Manager (create / update /
restore), now also the `adminSensitiveLimiter`, the Source Manager's field length limits, and admin
activity entries for create / update / refused writes. DELETE stays retired (410). `POST /run-check`
reports `skipped: true` ("No check ran") while monitoring is dormant instead of "manual check triggered".

## Public-output writes outside Manual Publish

- `POST /pages/bulk-regenerate`: slugs must be filesystem-safe; each page is rebuilt from its committed
  row, `pages.content` is replaced only if it still holds what was read (compare-and-swap — a publish in
  between wins, reported `page_changed`), then the file is written atomically. A failed file write is
  reported `html_write_failed` (the row stays the source of truth; HTML recovery restores the file).
  The activity entry lists every slug and its result; Page Manager shows failures instead of a success
  toast.
- `POST /pages/:slug/html-recovery`: unchanged (already atomic, pinned to a content hash, rewrites only
  the materialized copy of the committed row).
- Homepage management: breaking / badge changes now invalidate page caches like small-box changes.
- Media delete (`DELETE /media`, `/files`, deprecated `/`): `adminSensitiveLimiter` and an activity
  entry (`media_delete`, `media_delete_forced`, `media_delete_refused_in_use`).
- `/enterprise-persistence/recruitments/:id` writes: `adminSensitiveLimiter`, numeric id, JSON-object
  body. They write only enterprise metadata tables.

## Repository-level binding and `create_parent`

`repositories/recruitmentBindingGuard.js`: draft (`insertDraft`, `updateDraft`, `updateDraftLinkage`)
and review item (`bindRecruitmentId`) writes store an event only together with its own recruitment —
checked inside the same statement (`INSERT … SELECT … WHERE EXISTS`, `UPDATE … AND EXISTS`); a
mismatch is 409 `recruitment_event_binding_conflict`, an event without a recruitment is refused before
any write. Rebinding a review item to another recruitment without an event clears the old event.

Needs Matching → `create_parent`: the new recruitment id is recorded on the review item
(`processor_output.createdParentRecruitmentId`) before linking; a retry attaches to it instead of
creating a second recruitment. If the attach fails while nothing but its own events refers to the new
recruitment, it is deleted (events first) in one audited transaction
(`recruitment.create_parent_rolled_back`). A full single transaction would need every step to share a
connection; the current services each open their own transaction.

## Open items (not changed here)

- Editorial Review stays separate from the Review Center and does not gate publish.
- No server-side RBAC (single admin login; UI areas are not an authorization boundary).
- `PATCH /pages/:slug/restore` still rebuilds HTML with a non-atomic write (it is a Trash restore, not
  part of the publish path).
- The dashboard test expecting the copy "feature’s home" / "Summary only — open" fails in HEAD too;
  that copy no longer exists on the page.

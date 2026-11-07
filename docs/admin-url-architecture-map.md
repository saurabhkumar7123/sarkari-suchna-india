# Admin URL & record architecture map

Based on the code as of 2026-10-28 (local). "Not implemented" means the code does not do it.
Linked = a stored id used only for navigation; the other record works without it.
Dependent = the other record re-reads this one, so deleting this one breaks it.

## Record ownership at a glance

| Record | Table / storage | Deleted how | Restorable |
|---|---|---|---|
| Template Builder run | `extraction_template_runs` (+ `extraction_template_run_archive` marker) | Archive marker, or permanent `DELETE` | Archive: yes. Delete: no |
| Generator draft (unpublished) | `generator_drafts` `status='draft'` | Hard `DELETE … AND status='draft'` | No |
| Generator draft (published) | `generator_drafts` `status='published'` | Never (immutable history) | — |
| Public page | `pages` + `generated/jobs/<slug>.html` | Trash (`deleted=1`, HTML unlinked), then permanent `DELETE … AND deleted=1` | Trash: yes. Permanent: no |
| Review Center item | `recruitment_review_queue` | Not deletable; closed by Reject / resolved / published | — |
| Draft template | `draft_templates`, `draft_template_versions` | Archive (`status`), or permanent delete when unused | Archive: yes |
| Recruitment | `recruitments`, `recruitment_events`, `recruitment_extended` | Bulk "archive" = `lifecycle_state='closed'`; bulk delete = hard delete | Archive: yes |
| Official source | `monitored_sites` (+ `updates`, cascade) | Disable (`is_active`); hard delete only without monitoring history | Disable: yes |
| Audit / history | `extraction_template_audit`, `draft_template_audit`, `automation_audit_log`, `entity_versions`, `data/admin-activity.json` | Never deleted by any record delete | — |
| Media files | `storage/uploads/{pdf,images}` + `uploads/media-meta.json` | `unlink`; 409 `MEDIA_IN_USE` unless forced | No |
| Template sample PDFs | `storage/private/template-samples/<sha256>.pdf` | Never (shared by sha256 across runs) | — |

Published draft, saved draft and public page are three separate records. Deleting a page
does not change its published draft; deleting a draft does not touch a page or review item.

## 1. Template Builder — `/admin/template-builder`

Hash routes (one page, `public/assets/js/admin-template-builder.js`, `route()`):
`#templates` · `#new` · `#template=<ref>[/test]` · `#process` · `#run=<id>` · `#draft=<id>` · `#suggestions` · `#activity`.

| URL | Shows | Actions |
|---|---|---|
| `#process` | PDF upload + Recent previews (`purpose=generator_preview`), Active / Archived tabs | Process PDF; per run Archive / Restore / Delete… |
| `#template=<id>` | Template, versions, Test history (`purpose=template_test`) | Save draft version, test, activate, disable, archive |
| `#run=<id>` | **One extraction run** (its own ID): result, fields + PDF evidence, document type, blocks, matching, **Run record** card | Open run: correct fields, document type, match, re-run, discard, Create draft… Closed run: read-only. Run record: Archive / Restore / Delete… with the server's dependency check |
| `#draft=<id>` | A Template Builder–created Generator draft's field state | Correct fields (unpublished drafts only) |

API: `server/api/admin/templateBuilder.routes.js` → `templateBuilder.controller.js` →
`templateBuilder.service.js` → `templateBuilder.repository.js`.

Run links (`GET /runs/:id` and `GET /runs` return `links`, checked live):
- `draft` — `{ id, state: exists|deleted, status }`. **Dependent**: the draft's corrections
  re-read the run (`correctDraft`, `getDraftState` use `te.runId`).
- `review` — `{ id, state: exists|deleted, status, open }`. **Linked only**: the review item
  stores its own copy of the evidence (`processor_output.documentIntelligence.reviewEvidence`)
  and never reads the run.

Permanent delete (`POST /runs/:id/delete`, `confirm:true` + `confirmRunId`, typed `DELETE <id>` in the UI):
- One transaction: run row `FOR UPDATE`, draft row `FOR UPDATE` (`lockDraftForUpdate`), then the plan is re-checked and the `DELETE` repeats the rules in SQL.
- Blocked by: an existing Generator draft (open or published history), draft creation in progress, activation evidence of an active/retired template version, evidence for a pending profile suggestion.
- Not blocked by: a `draft_id` whose draft was deleted (stale link), any review item (kept; it then shows "Run #N — deleted").
- Kept: audit rows, the shared sample PDF, drafts, review items, recruitments, other runs.
- `create-draft` on a closed run whose draft was deleted answers 409 `DRAFT_DELETED` (process the PDF again).

Empty state: with no saved templates, selection falls back to the built-in universal
templates (`system:<TYPE>`); drafts still go to the Review Center and are never published automatically.

## 2. Draft Templates — `/admin/draft-templates`

Section layout of a draft by stage. Tables `draft_templates`, `draft_template_versions`,
`draft_template_audit`. Built-ins `builtin:<STAGE>` are read-only.
- Archive / unarchive: refused for the stage default.
- Permanent delete (`confirm`, `confirmTemplateId`, `expectedRowVersion`, typed DELETE): blocked by
  stage default (`TEMPLATE_IS_DEFAULT`) or any Generator draft — open or published — pinning it (`TEMPLATE_IN_USE`).
- Version delete: blocked for the current version or a pinned version. Restore = new version.
- Publish gates it adds: `STAGE_UPDATE_DATE_CONFLICT`, `TEMPLATE_PLACEHOLDER_EMPTY`.

## 3. Generator — `/generator`, `/generator?draftId=<id>`, `/generator?slug=<slug>`, `/generator#drafts`

- `?draftId=` opens an unpublished draft (published drafts are read-only history).
- `?slug=` opens a **live** page for editing; a page in Trash or permanently deleted now shows
  "Page /<slug> is not live", drops the slug from the URL and offers Trash / a new page.
- `#drafts` / sidebar: Saved drafts. Published rows carry `publishedPage.state`
  (`live|trash|missing|unknown`, `generatorDraft.service.resolvePublishedPageStates`):
  *Edit live page* / *View public page* only for `live`; *Open Trash* for `trash`; nothing for `missing`.
- Delete draft: `DELETE /api/admin/generator-drafts/:id` — unpublished only, hard delete. Review items
  and Template Builder runs that pointed at it then show the draft as deleted.
- **Manual Publish** = `POST /api/admin/pages` (`generator.controller.generatePage`), only from an explicit
  click + UI confirm. Blocked by (when a draft id is sent): draft not open, Template Builder publish gate
  (unresolved required fields, extraction not acknowledged, recruitment association unresolved, a legacy
  automatic `matched` association not yet confirmed by a person), draft-template gates, association
  conflict, review item rejected / frozen / `needs_matching`, a monitoring review item (`update_id`) that is
  not Approved (`review_item_not_approved`) (all re-read under the draft lock), draft prepared
  for another page (`draft_target_page_mismatch`), unbound draft onto a recruitment's page
  (`draft_page_recruitment_mismatch`), lifecycle update without a bound recruitment, canonical-page guard,
  page owned by another recruitment, unresolved date / link conflicts.
- Without a `generatorDraftId` only a direct edit of a live page is accepted, and it must name both the
  slug (`oldSlug`) and the page id (`page_id_required`, `page_identity_mismatch`). A new page without a draft
  is refused (`draft_required_for_new_page`); the Generator saves the draft first. No client flag skips a gate.
- A new page never takes the slug of a page in Trash (`slug_in_trash` for a typed URL; auto slugs are suffixed).
- `POST /api/admin/generator-drafts/:id/mark-published` is retired (410); drafts are marked published only
  inside the Manual Publish transaction.
- Lock order: `generator_drafts` row, then the `recruitment_review_queue` row. Manual Publish holds the draft
  row from its review re-check until COMMIT; Reject / Freeze / Unfreeze / Approve / Under review
  (`recruitmentReview.service.writeReviewDecisionLocked`) and the review → draft link take the same draft
  row first, so a decision either stops the publish or waits and is refused (`review_already_published`).
  A lock timeout or deadlock is a 409 `review_decision_busy`.

## 4. Review Center — `/admin/recruitment-review-queue[?id=<reviewId>|?update_id=<id>|?status=]`

- `?id=` is the **Review Center item ID**, never a run ID. The header shows "Review Center item <id>",
  the Update ID, the source run ("Template Builder Run #N", "(archived)" or "— deleted") and, when the
  draft is gone, "Draft ID: N — deleted".
- Detail (`GET /api/admin/recruitment-review-queue/:id`) adds `linked_draft.status`
  (`draft|published|missing|unavailable`), `linked_draft.publishedPage`, `source_run`, `template_extraction`
  (`draftDeleted` when the draft is gone) and `workflow` guidance.
- Shared component: `SSITemplateReview` (`admin-template-review.js`) renders Template Builder field checks
  in both the Review Center and Template Builder `#draft=`; the run page uses its own renderer. Page context,
  identity and actions are separate.
- Actions: Approve (not publish; required before Manual Publish only for monitoring items), Reject (notes required), Under Review, Freeze / Unfreeze, Needs-Matching
  resolution (attach / create parent / standalone / reject), Matching & decision (state token + confirm).
- Orphaned item (open, draft deleted): Edit Draft / Manual Publish hidden; guidance = Reject with a reason.
  Item #39 was in this state.
- `?update_id=` calls `ensure-from-update`, which can **create** a review row just by opening the URL.

## 5. Page Manager — `/admin/page-manager`; Trash — `/trash`

- Page Manager lists live pages (`pages.deleted=0`): edit (→ `/generator?slug=`), view, bind recruitment (link to `/admin/recruitments`), Trash.
- **Trash** (`DELETE /api/admin/pages/:slug`): `deleted=1`, HTML unlinked, caches invalidated, sitemap refreshed.
- **Restore** (`PATCH /pages/:slug/restore`): `deleted=0`, HTML rebuilt, sitemap refreshed.
- **Permanent delete** (`DELETE /pages/:slug/permanent`, typed DELETE in `/trash`): only `deleted=1` rows;
  a live page gets 409 `page_not_in_trash`. Sitemap refreshed.
- Not touched by any page delete: `generator_drafts` (published history keeps its slug/page id → shown as
  "page deleted"), review items, recruitments, `entity_versions`.
- Page-version UI: removed (no route, no UI; `pageVersions.removal.test.js`).

## 6. Public URLs — `/<slug>`, `/jobs/<slug>.html`, `/api/page/:slug`, `/sitemap.xml`

- `/<slug>` serves `generated/jobs/<slug>.html` from disk; a trashed / deleted page is 404 because its file is unlinked.
- Sitemap lists `pages.deleted=0` and is rewritten after publish, Trash, Restore and permanent delete.

## 7. Recruitments — `/admin/recruitments`

- Tables `recruitments`, `recruitment_events` (FK RESTRICT), `recruitment_extended` (CASCADE). Links on
  `pages`, `generator_drafts`, `updates`, `recruitment_review_queue` are `ON DELETE SET NULL`.
- Bulk archive = `lifecycle_state='closed'` (indistinguishable from a genuinely closed recruitment); bulk delete = audited hard delete, simple confirm.
- Binding: only unpublished drafts; rebind needs a reason (≥10 chars); trashed pages can't be linked.
- Stage alignment happens only inside Manual Publish (`lifecycleAtomicPublish.js`).
- Gap: `/api/admin/enterprise-persistence/recruitments/:id/soft-delete|restore` write `soft_delete_log` / `entity_versions` but never set `deleted_at`; no UI calls them.

## 8. Official Source Manager / monitoring — `/admin/monitoring`, `/admin/automation-control-center`

- Sources: `monitored_sites`; detected changes: `updates` (cascade on source delete; retention purge after `UPDATE_RETENTION_DAYS`).
- Safe GET only of the exact configured URL, approved official hosts, redirect checks per hop, robots, no recursive crawl.
- Every automation flag is OFF; `AUTO_PUBLISH_ENABLED` is hard-forced false; master switch + emergency stop; scheduler stays dormant.
- Exceptions to document: `SSC_USE_API=1` fetches a fixed SSC API URL; with the production pipeline enabled the
  PDF downloader may follow one same-host `.pdf` link from an HTML notice.
- Automation never attaches, creates or annotates a recruitment, even with `RECRUITMENT_PIPELINE_ENABLED` and
  `PRODUCTION_MONITORING_ENABLED` on: HIGH / create-eligible outcomes are stored as a Needs Matching
  `proposal` (`lifecycleSafety.toHumanReviewPersistence`). Enforced in `associationAudit.recordAssociationChange`
  (automation actors get 403 `automation_recruitment_binding_forbidden`) and by refusing
  `persistStrongMatchLinkage` / `createAnnouncementRecruitment`. Template Builder: a HIGH match is
  `proposed_match` until a person selects it. No recruitment merge endpoint exists.
- Source delete (`DELETE /automation-control-center/sources/:id`, `sourceDeletion.service`): signed-in actor,
  body `{ confirm: true, confirmSourceId }`, refused (409 `source_has_history`) while any `updates` row exists —
  use Disable; re-checked under a row lock, audited (`automation_audit_log`) in the same transaction; policy,
  rule and check-history files untouched. Legacy `DELETE /api/admin/sites/:id` is retired (410).
- Retention is report-only: the scheduler logs `planUpdateRetention`; it never deletes `updates`.
  `cleanupOldUpdates` (not scheduled) skips updates a review item, recruitment link or revision references.
- Automation never publishes and never deletes.
- Read-only integrity report: `node scripts/integrity-report-readonly.js [--json]` (local DB only).

## 9. Audit, history and files

- `extraction_template_audit`: run/template/draft actions incl. `run.deleted` with `linkedDraft` / `linkedReview` states.
- `draft_template_audit`, `automation_audit_log` (association changes in the same transaction), `entity_versions`
  (recruitment / review / workflow / draft; page versions are no longer written), `soft_delete_log`, `data/admin-activity.json`.
- Media Library `/admin/media`: hard unlink, `MEDIA_IN_USE` check ignores trashed pages.
- Template sample PDFs are sha256-addressed and never deleted by run delete.

## Workflows as implemented

Manual: PDF → Template Builder `#process` (run) → check / correct → Create draft (Generator draft + Review item,
`publishPolicy: human_publish_required`) → Review Center decision → Generator Preview → Manual Publish (gated) → `pages` + `/slug`.

Automation (dormant): approved source → safe GET → change detection (`updates`) → classification → unbound draft +
review queue (Needs Matching proposal) → human match / review → Manual Publish.

Human approval required for: every delete (typed for runs, templates, permanent page delete), archive/restore of runs
and templates, review decisions (reasons for reject / rebind), Manual Publish, and — for monitoring content — an Approve
decision before Manual Publish. Details of the current safety gates: `docs/admin-manual-automation-ui-separation.md`.

# Template Builder — completion report (local only)

Date: 2026-10-18 · Repository: `D:\sarkari-suchna-india` (branch `main`, HEAD `f80d753`, uncommitted)
Scope: local Windows development only. No production access, deployment, commit, push, Ollama,
new AI provider, automation activation, Auto-Publish or Telegram change.

Initial state, backups and the baseline test run: [`INITIAL-STATE.md`](INITIAL-STATE.md).

## 1. Outcome

The Template Builder is implemented and integrated into the existing admin (`/admin/template-builder`),
the Generator draft workflow, the Review Center and Manual Publish. It runs fully **deterministically**:
no AI provider is configured or approved, so AI assistance is reported as unavailable and no request is
ever sent. Verified by 8 new test suites (all passing), the full Jest suite (no regressions against the
baseline — see §8), an in-process end-to-end run against the local MySQL, and a read-only browser walk
of every new screen.

## 2. What an administrator can do

| Requirement | Where |
| --- | --- |
| Template list with search, document-type / kind / status filters, pagination, empty / loading / error states, last test, modified date, actions | Templates tab |
| Create template: name, official website name + URL, document type, universal or source profile | "New template" |
| Field registry editor: enable, label, type, Required/Optional + one-of group, source, PDF label aliases, hints, validation (pattern, min/max, allowed URL hosts), add registry or custom fields | Template editor |
| Save draft, test against a real sample PDF (upload or reuse an earlier sample), activate with typed confirmation, disable, duplicate, version history, compare versions, test history, audit history | Template editor |
| Process an official PDF (explicit confirm) → preview with value, type, Required/Optional, page, original PDF text, method, validation, state, alternatives; model confidence shown only for AI values | Process PDF → preview |
| Correct / verify / choose alternative / record an allowed exception / undo; add a PDF label mapping and re-run; change the document type; re-run extraction; re-run validation | Preview |
| Page viewer: extracted page text with the evidence highlighted + "Open the PDF at page N" (authenticated, sandboxed) | Preview |
| Vacancy tables: rows, category columns, row totals, grand total, validation issues; raw tables with column x-positions | Preview → Tables |
| Recruitment association: status, PDF-only identity used, candidates with matched / conflicting signals; select a recruitment or confirm "new" (new-recruitment notices only) | Preview / draft checks |
| Create the draft (typed confirmation) → Generator draft + Review Center item; duplicate PDF needs a second explicit confirmation | Preview |
| Draft checks after creation: same corrections on the draft, optional re-render of the body, gate status | `#draft=<id>` (linked from Review Center and from the Manual Publish 409) |
| Source-profile suggestions with evidence; accept (creates an inactive draft profile) or reject | Profile suggestions tab |
| Template Builder audit log | Activity tab |

## 3. Behaviour that is enforced server-side

- **Universal base + profiles.** Built-in universal templates are generated from the canonical
  `publicTemplates.js` (9 families covering all classifier types). Selection: active source profile for
  an *authorized* source → active saved universal → built-in universal; more than one active candidate
  or no family (UNKNOWN / IRRELEVANT) is a configuration error. A DB unique key
  (`active_scope_key`) prevents two active templates for one scope; activation also requires
  `expectedActiveVersionId`, so an active template is never replaced silently or concurrently.
- **Source trust.** A typed URL is never trusted by itself: a source is authorized only when its host
  matches a configured `monitored_sites` row (known mirrors rejected). Unauthorized URLs are not used
  to ground URL facts and are not written into drafts. Source profiles require an authorized source.
- **Activation.** Only after a test of the exact saved definition (`definition_sha`) whose result is
  eligible (readable PDF, matching document family, alias values pass their type, at least one
  required field found). Editing a draft invalidates its last test. Active versions are immutable;
  saving creates a new draft version.
- **Field states.** extracted · unverified · missing · uncertain · conflicting · manually corrected ·
  verified · exception. Only *verified*, *manually corrected* and *exception* resolve a required field;
  an extracted value still needs a human. Exceptions need an allowed reason and a ≥10-character note.
  Missing values stay null; uncertain / conflicting values are kept out of the draft body.
- **Required fields vary by document type**, with one-of groups (e.g. vacancy count *or* post-wise
  vacancies, fee *or* category fee, admit-card URL *or* release date *or* exam date).
- **Publication gate.** `generatePage` refuses a Template Builder draft (HTTP 409
  `template_validation_blocks_publish`) while required fields are unresolved, a stage update has no
  bound recruitment, a possible existing recruitment is undecided, an unreliable extraction is not
  acknowledged, or a duplicate is unconfirmed. Recomputed from the stored field states and the draft's
  current recruitment binding — never from a request flag. Fails closed if evaluation errors.
- **Server-owned draft metadata.** `payload.templateExtraction` can only be written by the Template
  Builder service; the generic draft save can neither inject, replace nor drop it.
- **Recruitment matching** reuses the existing matcher (PDF-derived identity only). A stage update is
  associated only on a HIGH match that the safety policy turns into ATTACH; otherwise the association
  stays empty, candidates and evidence are kept, the Review Center item is `needs_matching`, and
  publication is blocked. No recruitment is ever created for a stage update. The existing Review
  Center attach flow binds the draft and unblocks the gate.
- **Idempotency / duplicates.** Draft creation claims the run atomically (`previewed → creating_draft`);
  repeating the request returns the same draft. The same PDF bytes (sha256) that already produced a
  draft, or a monitoring update with the same `document_hash`, is a duplicate notice.
- **Concurrency.** Runs carry a revision; stale corrections get 409. Templates carry `row_version`.
- **PDF text is data.** Values whose evidence reads like an instruction ("ignore previous
  instructions", "system:", "mark … verified", "set x to", "publish now") are withheld; scalar values
  that span table cells (` | `) are withheld; list rows that repeat a still-conflicting date are withheld.

## 4. PDF extraction findings and fix

Checked on synthetic fixtures and on real official PDFs already in the repo
(`tests/fixtures/generator-pdf/…`):

| Property | Result |
| --- | --- |
| Page numbers, per-page text, headings, links (annotation + text URLs) | preserved (existing) |
| Devanagari / Hindi | preserved in values and evidence (tests with Hindi labels and digits) |
| Table rows / columns | preserved as string cells (existing) |
| **Column x-positions** | **were dropped** by `recordsFromColumnItems` — **fixed**: records now carry `cellX` / `cellX1`, page tables carry `rowCellX` and clustered `columnPositions`. Set only when the geometric split matches the text split one-to-one; `cells` output is unchanged. On the real SSC tentative-vacancies PDF all 12 tables now have positions. |
| Complex vacancy tables | validated (row sums, total row); a table with problems is shown but never turned into facts (real 30-row SSC table: uncertain, not flattened) |
| Empty / scanned / garbled PDFs | reported unreliable; preview still created for manual entry; configuration error until a person sets the document type; publish needs resolution + acknowledgement |
| OCR | only the existing offline tesseract.js path; values on OCR pages are uncertain |

## 5. AI provider policy

- No Ollama anything; no new dependency; no paid / cloud API; nothing sent externally.
- `server/lib/recruitment/templateBuilder/aiAssist.js` passes a no-op provider unless **both**
  `TEMPLATE_BUILDER_AI_ASSIST=true` **and** the existing local provider (`LOCAL_AI_PROVIDER`,
  `LOCAL_AI_MODEL`, loopback/private endpoint) are configured; paid vendors stay hard-locked.
- Interface a future approved provider must implement (same as `aiProvider.js`):
  `{ id, kind: "local", paid: false, model, maxInputChars, status(), structuredJson({ name, schema, system, user, timeoutMs }) }`
  → `{ ok, data, model, usage, error? }`. Output is schema-normalised, then grounded against the PDF
  exactly like deterministic values; PDF text is user-message data only.
- UI states which values are deterministic and that AI is unavailable (reason shown).

## 6. Database (migration status)

`db/migrations/2026-10-18-template-builder.sql` — additive, `CREATE TABLE IF NOT EXISTS` only:
`extraction_templates`, `extraction_template_versions`, `extraction_template_runs`,
`extraction_template_suggestions`, `extraction_template_audit`. Field definitions are JSON per version
(no column per field).

- **Applied to the local `jobportal` database** with `npm run migrate:template-builder:local`
  (refuses non-localhost hosts and `NODE_ENV=production`; re-run is a no-op — verified).
- **Not applied to production.** Listed as #19 in `MIGRATION_ORDER.txt` (optional indexes renumbered #20).
- Without the tables the API answers 503 with the migration instruction; built-in templates still list.

## 7. Files

New:

| File | Purpose |
| --- | --- |
| `server/lib/recruitment/templateBuilder/fieldRegistry.js` | universal field registry, families, default required fields, aliases |
| `…/templateDefinition.js` | Joi definition schema, safe regex check, built-in templates, hash, version diff, scope key |
| `…/fieldValidation.js` | typed validators, field states, required groups, publication blocks / warnings, exception policy |
| `…/aliasExtraction.js` | deterministic label (alias) extraction from lines, table cells, link anchors + grounding |
| `…/layoutFingerprint.js` | structural layout fingerprint / similarity |
| `…/templateSelection.js` | source identity validation, template selection |
| `…/recruitmentMatch.js` | association status on top of the existing matcher |
| `…/aiAssist.js` | AI boundary (disabled provider by default) |
| `…/templateExtraction.js` | analysis → per-field preview, corrections, eligibility, draft rendering, reviewEvidence |
| `…/publishGate.js` | Manual Publish gate for template drafts |
| `…/profileSuggestions.js` | evidence-based profile suggestions |
| `…/index.js` | module index |
| `server/repositories/templateBuilder.repository.js` | parameterized SQL |
| `server/services/templateBuilder.service.js` | business operations, transactions, audit, sample store |
| `server/controllers/admin/templateBuilder.controller.js`, `server/api/admin/templateBuilder.routes.js`, `server/validations/templateBuilder.validation.js` | API |
| `db/migrations/2026-10-18-template-builder.sql`, `scripts/apply-template-builder-migration.js` | storage |
| `private/admin-template-builder.html`, `public/assets/js/admin-template-builder.js`, `public/assets/js/admin-template-review.js`, `public/assets/css/admin/template-builder.css` | UI |
| `tests/templateBuilder.{lib,extraction,service,integration,publishGate.controller,realPdf}.test.js`, `tests/generatorDraft.serverOwnedMeta.test.js`, `tests/pdfGeneratorExtract.columnPositions.test.js`, `tests/fixtures/templates/templateBuilderFixtures.js` | tests (synthetic fixtures are marked as such) |
| `docs/template-builder/*.md` | these reports |

Changed (all edits additive; the user's existing modifications were kept):

| File | Change |
| --- | --- |
| `server/services/pdfGeneratorExtract.service.js` | cell x-positions (`rowCellBoxes`, `cellX`/`cellX1`, `tableColumnPositions`, `rowCellX`/`columnPositions`); exports for tests |
| `server/lib/recruitment/documentIntelligence/grounding.js` | one export: `buildGroundingContext` |
| `server/services/generatorDraft.service.js` | `SERVER_OWNED_DRAFT_META_KEYS` (`templateExtraction`) + optional `serverOwnedMeta` on `saveDraft` |
| `server/controllers/admin/generator.controller.js` | template publish gate (409) before any transaction |
| `server/controllers/admin/recruitmentReviewQueue.controller.js` | `template_extraction` on detail; guidance never says "publish allowed" while blocked |
| `server/api/admin/protected.routes.js`, `server/app.js` | mount API; serve `/admin/template-builder` behind `verifyToken` |
| `public/assets/js/admin-nav.js` | "Template Builder" link (Content group); nav version constant unchanged |
| `private/admin-recruitment-review-queue.html`, `public/assets/js/admin-recruitment-review-queue.js` | Template Builder panel; script `?v=17 → 18` |
| `private/generator.html` | link "Process with a template" in the PDF Extract popover (generator.js untouched) |
| `tests/adminAssetCacheVersion.test.js`, `tests/recruitmentsIa.simplification.test.js` | pinned RRQ script version/hash 17 → 18 (the pin test requires the bump) |
| `package.json` | `migrate:template-builder:local` script |
| `db/migrations/MIGRATION_ORDER.txt` | entry #19 |
| `.gitignore` | `storage/private/` (sample PDFs) |

## 8. Verification (actual results)

| Check | Result |
| --- | --- |
| New suites (8) | **all pass** (132 tests) |
| Full Jest suite, baseline | 53 failed suites / 75 failed tests / 7890 passed (pre-existing) |
| Full Jest suite, after | 53 failed suites / 75 failed tests / **8022 passed** / 1 skipped (403 suites, 8 new) |
| Failing-test diff vs baseline | **identical set of 75 failing tests; 0 new failures** (a second pinned RRQ version `?v=17` failed mid-work and was updated with the intended bump) |
| ESLint, all new/changed server, script and test files | 0 problems in new files; remaining 4 errors / 3 warnings are pre-existing lines in `app.js`, `generator.controller.js`, `grounding.js`, `pdfGeneratorExtract.service.js` |
| Prettier | new server/test files formatted with the repo config (`public/`, `private/` are prettier-ignored by the repo) |
| `node --check` on new browser scripts | pass |
| Local migration | applied, idempotent re-run verified |
| In-process E2E (real app + local MySQL, `.tmp-template-builder/e2e-inprocess.js`) | profile for unconfigured source → 400; activate without test → 409; test on real SSC PDF eligible (coverage 89%, column positions present); activate / disable ok; process without confirm → 400; preview created with **no** draft; bad type → 400; exception recorded; stale revision → 409; draft #37 + Review Center #39 (`needs_matching`, recruitment empty); repeat create-draft → same draft; Review Center detail `publishAllowed: false`; **Manual Publish → 409 `template_validation_blocks_publish`**; audit trail complete |
| Browser (read-only harness, no login) | all 7 views render with no script errors; status badges show AI unavailable, deterministic only, automation dormant, Auto-Publish locked OFF; evidence viewer highlights the page text. Two UI bugs found and fixed (literal "null" text; version label of a disabled template) |

Not run: `npm run lint` over the whole repository (only touched files), production/staging anything,
a logged-in browser session on the user's dev server (dev auto-login is disabled in `.env`;
auto-review also declined an in-browser login), real OCR on a scanned PDF (offline path exists, covered
by the existing `ocrOfflineSafety` tests only).

## 9. Local test data created

In the local `jobportal` database only: templates #1 ("LOCAL TEST — Vacancy update universal",
disabled) and #2 ("LOCAL TEST — second universal", draft), runs #1–#2, audit rows, Generator draft
**#37** and Review Center item **#39** (from the official SSC notice already in the repo fixtures).
Two sample PDFs under `storage/private/template-samples/` (copies of repo fixtures; now git-ignored).
Nothing was deleted. To remove the test draft/review use the existing Generator draft delete and Review
Center reject actions; template rows are harmless history (disabled / draft).

## 10. Limitations and follow-ups

- AI-assisted extraction is unavailable until a provider is approved and configured (§5).
- Deterministic extraction quality is that of the existing pipeline (e.g. a notice title can be read
  from the subject line; identity heuristics can be wrong) — every required value needs a human check,
  which the gate enforces.
- Profile suggestions use structural features of the first pages; they are proposals only.
- Draft-level corrections update field states; the Generator body changes only with the explicit
  "re-render" option (human edits are not overwritten silently).
- A person can still publish text typed directly in the Generator without a draft id — the existing
  manual path; the gate applies to Template Builder drafts.
- If loading a draft for publish fails (DB error), the existing generator code continues without draft
  context; the new gate itself fails closed.
- `ADMIN_NAV_VERSION` was intentionally left at "32" (four existing tests pin it); browsers holding a
  cached `admin-nav.js?v=…` may show the new link only after a hard refresh.
- Bot automation integration is built (same service functions; `processPdf`-equivalent analysis is
  pure and injectable) but **not wired** to the scheduler/worker, which stay dormant.

## 11. How to use (local)

1. `npm run migrate:template-builder:local` (once; local DB only).
2. Start the dev server as usual and open **Content → Template Builder**.
3. Optional: duplicate a built-in universal template, adjust fields / required settings / PDF labels,
   **Save draft**, **Run test** with a real sample PDF, then **Activate…** (type `ACTIVATE`).
4. **Process PDF**: choose the PDF, enter the official website name/URL, tick the confirmation,
   press **Process PDF**. Review each field (Review… → verify / correct / choose / exception / label
   mapping), resolve the recruitment association, then **Create draft…** (type `CREATE`).
5. The draft opens in the Generator (`/generator?draftId=…`) and appears in the Review Center.
   Manual Publish stays blocked until the listed checks are resolved; publishing is always a person.

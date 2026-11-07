# Template Builder — initial repository state (recorded before any edit)

Recorded: 2026-10-18 09:50 IST, local Windows workstation only.

| Item | Value |
| --- | --- |
| Repository | `D:\sarkari-suchna-india` |
| Branch | `main` |
| HEAD | `f80d753bcd48c00d922a72a26fadcd1023ca8866` ("Add selective full intended project production sync script.") |
| Working tree | 362 `git status --porcelain` entries (modified, deleted and untracked user work-in-progress) |
| Production access | none (no SSH, no production DB, no deploy) |

## Preserved work

- No reset, clean, stash, checkout/restore, commit or push was run.
- Before editing, a copy of every pre-existing file that was going to be changed, plus the full
  `git status --porcelain`, `git diff --stat` and HEAD, was saved outside the repository:
  `D:\ssi-template-builder\pre-edit-backup-20261018-0950\` (with `SHA256SUMS.txt`).
- Two further files received small additive edits without a prior copy; their exact changes are listed
  in the completion report (`grounding.js`: one export line; `generatorDraft.service.js`: server-owned
  draft metadata).

## AI provider audit (before design)

| Finding | Evidence |
| --- | --- |
| No Ollama integration exists | `Ollama` appears only in tests that assert its absence (`tests/setup/guards.js`, `tests/documentIntelligence.freeAi.test.js`, …) |
| Existing provider abstraction | `server/lib/recruitment/documentIntelligence/aiProvider.js`: local OpenAI-compatible endpoint only; paid vendors hard-locked (`PAID_AI_HARD_LOCKED = true`) |
| Local provider configured? | No — `LOCAL_AI_PROVIDER` unset → status "no_local_provider_configured" |
| Paid provider | `server/services/openAiChat.service.js` exists but is dormant and hard-locked; `OPENAI_API_KEY` is empty |
| Conclusion | No approved, configured AI provider. Template Builder is deterministic; AI-assisted operations report "unavailable". |

## Existing architecture reused

- PDF extraction: `server/services/pdfGeneratorExtract.service.js` (pdf-parse + pdfjs, per-page text,
  headings, links, tables, OCR via already-installed tesseract.js + local traineddata).
- Document intelligence pipeline: `analyzeOfficialDocument` (classification, PDF-only identity,
  grounding, matching via `evaluateLifecycleMatch` + `resolvePersistenceDecision`, OCR withholding,
  vacancy-table validation, verified draft rendering).
- Canonical public templates / field registry: `documentIntelligence/publicTemplates.js`.
- Generator drafts (`generator_drafts`), Review Queue (`recruitment_review_queue`), Manual Publish
  (`generatePage`), admin auth (JWT session + CSRF + rate limits), admin shell / nav.
- `documentIdentityMatcher.js` (mentioned in historical audits) does **not** exist locally; nothing was
  copied from production.

## Baseline test run (before any code change)

`npx cross-env NODE_ENV=test npx jest --runInBand --silent`

- Test Suites: **53 failed**, 342 passed, 395 total
- Tests: **75 failed**, 1 skipped, 7890 passed, 7966 total

These 75 failures pre-date this work (they are in the user's work-in-progress); the list is kept in
`.tmp-template-builder/baseline-failing-suites.txt`.

## Safety state observed

Automation dormant, master switch OFF, scheduler dormant ("updates: scheduler remains dormant by
automation flags"), Auto-Publish hard-locked (`isAutoPublishBlocked()` always `true`), Telegram
delivery off. None of these were changed.

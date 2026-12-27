-- Move published recruitment pages whose current stage is Document Verification,
-- Medical or Joining from the Document homepage section to Result.
--
-- Safety:
--   * Updates pages.status only. Slug, title, raw_text, recruitment linkage,
--     page_versions history and URLs stay unchanged.
--   * Standalone Document pages (no recruitment) stay in Document.
--   * Pages already on Result are left as they are.
--   * Idempotent: a second run matches no rows.
--
-- After this SQL, rebuild the public HTML of the moved pages so the job page
-- badge matches Result (scripts/apply-dv-medical-joining-result-section.js).
--
-- Rollback (only if those pages must return to Document):
--   UPDATE pages p
--   INNER JOIN recruitment_events e
--     ON e.recruitment_id = p.recruitment_id AND e.status = 'active'
--   SET p.status = 'document'
--   WHERE p.deleted = 0
--     AND LOWER(TRIM(p.status)) = 'result'
--     AND LOWER(TRIM(e.event_type)) IN ('dv', 'medical', 'joining');

UPDATE `pages` AS p
INNER JOIN `recruitment_events` AS e
  ON e.`recruitment_id` = p.`recruitment_id`
 AND e.`status` = 'active'
SET p.`status` = 'result'
WHERE p.`deleted` = 0
  AND p.`recruitment_id` IS NOT NULL
  AND LOWER(TRIM(p.`status`)) = 'document'
  AND LOWER(TRIM(e.`event_type`)) IN ('dv', 'medical', 'joining');

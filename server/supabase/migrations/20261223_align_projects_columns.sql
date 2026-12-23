-- =============================================================================
-- ShramFlow: Align public.projects columns with active backend & UI
-- Fixes: "Could not find the 'work_type' column of 'projects' in the schema cache"
-- Safe & idempotent (ADD COLUMN IF NOT EXISTS; zero existing rows modified/deleted).
-- =============================================================================

BEGIN;

ALTER TABLE public.projects
    ADD COLUMN IF NOT EXISTS description TEXT,
    ADD COLUMN IF NOT EXISTS budget NUMERIC(15,2),
    ADD COLUMN IF NOT EXISTS site_location TEXT,
    ADD COLUMN IF NOT EXISTS start_date DATE,
    ADD COLUMN IF NOT EXISTS end_date DATE,
    ADD COLUMN IF NOT EXISTS last_entry_date DATE,
    ADD COLUMN IF NOT EXISTS work_type TEXT,
    ADD COLUMN IF NOT EXISTS rate_type TEXT DEFAULT 'per_meter',
    ADD COLUMN IF NOT EXISTS default_rate NUMERIC(10,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_work_target NUMERIC(10,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_work_done NUMERIC(10,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS progress_percent NUMERIC(5,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS efficiency_score NUMERIC(10,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS health_status TEXT DEFAULT 'Good',
    ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_projects_org_not_deleted
    ON public.projects (organization_id)
    WHERE is_deleted = FALSE;

NOTIFY pgrst, 'reload schema';

COMMIT;

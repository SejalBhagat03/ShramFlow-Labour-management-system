-- =============================================================================
-- ShramFlow Phase 2A Migration: Offline Idempotency, Atomic Settlement & Integrity
-- File: 20261223_offline_idempotency_and_integrity.sql
--
-- IMPORTANT:
--   1. Do NOT run blindly against production. Run the read-only precondition
--      queries in the Phase 2A review report first in Supabase SQL Editor.
--   2. Back up / snapshot production (or verify Supabase PITR/daily backup).
--   3. Apply this migration BEFORE deploying the Phase 2A backend code.
--   4. Migration is additive & idempotent; no existing rows are deleted.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Align missing live-DB tables & columns identified by precondition check
--    (All statements are additive / IF NOT EXISTS; safe on existing data.)
-- -----------------------------------------------------------------------------

-- 1a. Columns missing in live sharmflow2026 database
ALTER TABLE public.work_entries
    ADD COLUMN IF NOT EXISTS payment_id UUID REFERENCES public.payments(id) ON DELETE SET NULL;

ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES public.projects(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS payment_verified_at TIMESTAMPTZ;

-- 1b. Missing audit_logs table (required by logAudit() and settle_work_entries_atomic)
CREATE TABLE IF NOT EXISTS public.audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id UUID NOT NULL,
    old_value JSONB,
    new_value JSONB,
    ip_address TEXT,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Supervisors can view organization logs" ON public.audit_logs;
CREATE POLICY "Supervisors can view organization logs" ON public.audit_logs
    FOR SELECT TO authenticated
    USING (
        organization_id = (SELECT organization_id FROM public.profiles WHERE user_id = auth.uid() LIMIT 1)
        AND (
            public.has_role(auth.uid(), 'supervisor')
            OR public.has_role(auth.uid(), 'admin')
            OR public.has_role(auth.uid(), 'superadmin')
        )
    );

-- 1c. Missing edit_history table (used by workController.updateWorkEntry)
CREATE TABLE IF NOT EXISTS public.edit_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL,
    entity_id UUID NOT NULL,
    previous_data JSONB,
    updated_data JSONB,
    reason TEXT,
    updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.edit_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Org supervisors view edit history" ON public.edit_history;
CREATE POLICY "Org supervisors view edit history" ON public.edit_history
    FOR SELECT TO authenticated
    USING (
        organization_id = (SELECT organization_id FROM public.profiles WHERE user_id = auth.uid() LIMIT 1)
        AND (
            public.has_role(auth.uid(), 'supervisor')
            OR public.has_role(auth.uid(), 'admin')
            OR public.has_role(auth.uid(), 'superadmin')
        )
    );

-- 1d. Missing trash table (used by soft-delete Recycle Bin & project deletion)
CREATE TABLE IF NOT EXISTS public.trash (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL,
    entity_id UUID NOT NULL,
    data JSONB NOT NULL,
    deleted_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_restored BOOLEAN NOT NULL DEFAULT FALSE
);

ALTER TABLE public.trash ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Org supervisors manage trash" ON public.trash;
CREATE POLICY "Org supervisors manage trash" ON public.trash
    FOR ALL TO authenticated
    USING (
        organization_id = (SELECT organization_id FROM public.profiles WHERE user_id = auth.uid() LIMIT 1)
        AND (
            public.has_role(auth.uid(), 'supervisor')
            OR public.has_role(auth.uid(), 'admin')
            OR public.has_role(auth.uid(), 'superadmin')
        )
    )
    WITH CHECK (
        organization_id = (SELECT organization_id FROM public.profiles WHERE user_id = auth.uid() LIMIT 1)
        AND (
            public.has_role(auth.uid(), 'supervisor')
            OR public.has_role(auth.uid(), 'admin')
            OR public.has_role(auth.uid(), 'superadmin')
        )
    );

-- 1e. Remove legacy duplicate ledger triggers ONLY if the newer guarded triggers exist.
--     Live DB has BOTH trigger_payment_ledger + trg_sync_payment_ledger AND
--     BOTH trigger_work_ledger + trg_sync_work_ledger (risking double debits/credits
--     and debits on pending/failed Razorpay orders).
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'payments' AND t.tgname = 'trg_sync_payment_ledger'
    ) THEN
        DROP TRIGGER IF EXISTS trigger_payment_ledger ON public.payments;
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'work_entries' AND t.tgname = 'trg_sync_work_ledger'
    ) THEN
        DROP TRIGGER IF EXISTS trigger_work_ledger ON public.work_entries;
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 1f. Precondition checks (abort cleanly if any other live column/value drifts)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
    missing_cols TEXT[];
    bad_work_statuses TEXT[];
    bad_payment_methods TEXT[];
    bad_payment_statuses TEXT[];
BEGIN
    SELECT array_agg(req.tbl || '.' || req.col)
    INTO missing_cols
    FROM (VALUES
        ('organizations', 'id'),
        ('profiles', 'user_id'),
        ('profiles', 'organization_id'),
        ('labourers', 'id'),
        ('labourers', 'organization_id'),
        ('work_entries', 'id'),
        ('work_entries', 'organization_id'),
        ('work_entries', 'labourer_id'),
        ('work_entries', 'amount'),
        ('work_entries', 'status'),
        ('work_entries', 'payment_id'),
        ('work_entries', 'is_deleted'),
        ('payments', 'id'),
        ('payments', 'organization_id'),
        ('payments', 'labourer_id'),
        ('payments', 'supervisor_id'),
        ('payments', 'amount'),
        ('payments', 'method'),
        ('payments', 'status'),
        ('payments', 'transaction_date'),
        ('payments', 'payment_verified_at'),
        ('audit_logs', 'organization_id')
    ) AS req(tbl, col)
    LEFT JOIN information_schema.columns c
        ON c.table_schema = 'public'
       AND c.table_name = req.tbl
       AND c.column_name = req.col
    WHERE c.column_name IS NULL;

    IF missing_cols IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition failed - missing required columns: %. Run read-only precondition queries and align schema first.', array_to_string(missing_cols, ', ');
    END IF;

    SELECT array_agg(DISTINCT status)
    INTO bad_work_statuses
    FROM public.work_entries
    WHERE status IS NOT NULL
      AND status NOT IN ('draft', 'pending', 'submitted', 'approved', 'rejected', 'paid', 'flagged');

    IF bad_work_statuses IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition failed - unexpected work_entries.status values: %', array_to_string(bad_work_statuses, ', ');
    END IF;

    SELECT array_agg(DISTINCT method)
    INTO bad_payment_methods
    FROM public.payments
    WHERE method IS NOT NULL
      AND method NOT IN ('cash', 'upi', 'manual_upi', 'bank', 'razorpay');

    IF bad_payment_methods IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition failed - unexpected payments.method values: %', array_to_string(bad_payment_methods, ', ');
    END IF;

    SELECT array_agg(DISTINCT status)
    INTO bad_payment_statuses
    FROM public.payments
    WHERE status IS NOT NULL
      AND status NOT IN ('pending', 'unpaid', 'paid', 'failed');

    IF bad_payment_statuses IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition failed - unexpected payments.status values: %', array_to_string(bad_payment_statuses, ', ');
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Idempotency columns & partial unique indexes
-- -----------------------------------------------------------------------------
ALTER TABLE public.work_entries
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_work_entries_org_idempotency
    ON public.work_entries (organization_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_org_idempotency
    ON public.payments (organization_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Ensure updated_at trigger exists on work_entries for optimistic concurrency
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'work_entries'
          AND t.tgname = 'update_work_entries_updated_at'
    ) THEN
        CREATE TRIGGER update_work_entries_updated_at
            BEFORE UPDATE ON public.work_entries
            FOR EACH ROW
            EXECUTE FUNCTION public.update_updated_at_column();
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 3. Idempotency response store (used by atomic batch operations like auto-settle)
--    Locked down to service_role only (no client access).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.idempotency_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    response_payload JSONB NOT NULL,
    created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (organization_id, scope, idempotency_key)
);

ALTER TABLE public.idempotency_records ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.idempotency_records FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.idempotency_records TO service_role;

CREATE INDEX IF NOT EXISTS idx_idempotency_records_created_at
    ON public.idempotency_records (created_at DESC);

-- -----------------------------------------------------------------------------
-- 4. Align CHECK constraints with active backend enums (precondition-verified above)
-- -----------------------------------------------------------------------------
ALTER TABLE public.work_entries DROP CONSTRAINT IF EXISTS work_entries_status_check;
ALTER TABLE public.work_entries
    ADD CONSTRAINT work_entries_status_check
    CHECK (status IN ('draft', 'pending', 'submitted', 'approved', 'rejected', 'paid', 'flagged'));

ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_method_check;
ALTER TABLE public.payments
    ADD CONSTRAINT payments_method_check
    CHECK (method IN ('cash', 'upi', 'manual_upi', 'bank', 'razorpay'));

ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE public.payments
    ADD CONSTRAINT payments_status_check
    CHECK (status IN ('pending', 'unpaid', 'paid', 'failed'));

-- -----------------------------------------------------------------------------
-- 5. Atomic settlement RPC (single Postgres transaction + row locking + NUMERIC math)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.settle_work_entries_atomic(
    _org_id UUID,
    _supervisor_id UUID,
    _project_id UUID DEFAULT NULL,
    _global BOOLEAN DEFAULT FALSE,
    _method TEXT DEFAULT 'cash',
    _ceiling NUMERIC DEFAULT 15000,
    _transaction_date DATE DEFAULT NULL,
    _idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_existing_response JSONB;
    v_tx_date DATE := COALESCE(_transaction_date, (NOW() AT TIME ZONE 'Asia/Kolkata')::DATE);
    v_total_entries INTEGER := 0;
    v_settled JSONB := '[]'::JSONB;
    v_flagged JSONB := '[]'::JSONB;
    v_total_settled NUMERIC(14,2) := 0;
    v_group RECORD;
    v_payment_id UUID;
    v_payment_idem_key TEXT;
    v_result JSONB;
BEGIN
    IF _org_id IS NULL OR _supervisor_id IS NULL THEN
        RAISE EXCEPTION 'organization_id and supervisor_id are required';
    END IF;

    IF _method NOT IN ('cash', 'upi', 'manual_upi', 'bank') THEN
        RAISE EXCEPTION 'Invalid payment method: %', _method;
    END IF;

    IF _ceiling IS NULL OR _ceiling <= 0 THEN
        RAISE EXCEPTION 'Settlement ceiling must be positive';
    END IF;

    -- Serialize duplicate retries sharing the same org + scope + idempotency key
    IF _idempotency_key IS NOT NULL AND length(btrim(_idempotency_key)) > 0 THEN
        PERFORM pg_advisory_xact_lock(
            hashtext(_org_id::TEXT || ':auto-settle:' || _idempotency_key)
        );

        SELECT response_payload
        INTO v_existing_response
        FROM public.idempotency_records
        WHERE organization_id = _org_id
          AND scope = 'auto-settle'
          AND idempotency_key = _idempotency_key;

        IF v_existing_response IS NOT NULL THEN
            RETURN jsonb_set(v_existing_response, '{replayed}', 'true'::JSONB, TRUE);
        END IF;
    END IF;

    -- Lock eligible approved, unpaid, non-deleted rows in deterministic order to avoid deadlocks
    DROP TABLE IF EXISTS pg_temp._locked_settlement_entries;
    CREATE TEMP TABLE _locked_settlement_entries (
        id UUID PRIMARY KEY,
        labourer_id UUID NOT NULL,
        project_id UUID,
        amount NUMERIC(12,2) NOT NULL
    ) ON COMMIT DROP;

    INSERT INTO _locked_settlement_entries (id, labourer_id, project_id, amount)
    SELECT w.id, w.labourer_id, w.project_id, COALESCE(w.amount, 0)::NUMERIC(12,2)
    FROM public.work_entries w
    WHERE w.organization_id = _org_id
      AND w.status = 'approved'
      AND w.payment_id IS NULL
      AND COALESCE(w.is_deleted, FALSE) = FALSE
      AND (_global = TRUE OR _project_id IS NULL OR w.project_id = _project_id)
    ORDER BY w.id
    FOR UPDATE;

    SELECT COUNT(*) INTO v_total_entries FROM _locked_settlement_entries;

    IF v_total_entries = 0 THEN
        v_result := jsonb_build_object(
            'success', TRUE,
            'replayed', FALSE,
            'message', 'No pending entries to settle',
            'count', 0,
            'summary', jsonb_build_object(
                'total_entries_processed', 0,
                'labourers_settled', 0,
                'labourers_flagged', 0,
                'total_amount_settled', 0
            ),
            'details', jsonb_build_object(
                'settled', '[]'::JSONB,
                'flagged', '[]'::JSONB
            )
        );
    ELSE
        FOR v_group IN
            SELECT
                labourer_id,
                SUM(amount)::NUMERIC(14,2) AS total_amount,
                COUNT(*) AS entry_count,
                array_agg(id ORDER BY id) AS entry_ids,
                (array_agg(project_id ORDER BY id) FILTER (WHERE project_id IS NOT NULL))[1] AS primary_project_id
            FROM _locked_settlement_entries
            GROUP BY labourer_id
            ORDER BY labourer_id
        LOOP
            IF v_group.total_amount <= 0 THEN
                v_flagged := v_flagged || jsonb_build_array(jsonb_build_object(
                    'labourerId', v_group.labourer_id,
                    'amount', v_group.total_amount,
                    'reason', 'NON_POSITIVE_TOTAL',
                    'entryCount', v_group.entry_count
                ));
                CONTINUE;
            END IF;

            IF v_group.total_amount > _ceiling THEN
                v_flagged := v_flagged || jsonb_build_array(jsonb_build_object(
                    'labourerId', v_group.labourer_id,
                    'amount', v_group.total_amount,
                    'reason', 'EXCEEDS_AUTO_SETTLE_CEILING',
                    'entryCount', v_group.entry_count
                ));
                CONTINUE;
            END IF;

            v_payment_idem_key := CASE
                WHEN _idempotency_key IS NOT NULL AND length(btrim(_idempotency_key)) > 0
                    THEN left(_idempotency_key, 90) || ':' || v_group.labourer_id::TEXT
                ELSE NULL
            END;

            INSERT INTO public.payments (
                organization_id,
                labourer_id,
                supervisor_id,
                project_id,
                amount,
                method,
                status,
                transaction_date,
                payment_verified_at,
                idempotency_key
            )
            VALUES (
                _org_id,
                v_group.labourer_id,
                _supervisor_id,
                v_group.primary_project_id,
                v_group.total_amount,
                _method,
                'paid',
                v_tx_date,
                NOW(),
                v_payment_idem_key
            )
            RETURNING id INTO v_payment_id;

            UPDATE public.work_entries
            SET payment_id = v_payment_id,
                status = 'paid'
            WHERE id = ANY(v_group.entry_ids)
              AND organization_id = _org_id
              AND status = 'approved'
              AND payment_id IS NULL;

            INSERT INTO public.audit_logs (
                organization_id,
                user_id,
                action,
                entity_type,
                entity_id,
                new_value
            )
            VALUES (
                _org_id,
                _supervisor_id,
                'AUTO_SETTLE_PAYMENT',
                'Payment',
                v_payment_id,
                jsonb_build_object(
                    'amount', v_group.total_amount,
                    'method', _method,
                    'labourer_id', v_group.labourer_id,
                    'entryIds', to_jsonb(v_group.entry_ids),
                    'idempotency_key', v_payment_idem_key
                )
            );

            v_settled := v_settled || jsonb_build_array(jsonb_build_object(
                'labourerId', v_group.labourer_id,
                'amount', v_group.total_amount,
                'payment_id', v_payment_id,
                'entryCount', v_group.entry_count
            ));
            v_total_settled := v_total_settled + v_group.total_amount;
        END LOOP;

        v_result := jsonb_build_object(
            'success', TRUE,
            'replayed', FALSE,
            'summary', jsonb_build_object(
                'total_entries_processed', v_total_entries,
                'labourers_settled', jsonb_array_length(v_settled),
                'labourers_flagged', jsonb_array_length(v_flagged),
                'total_amount_settled', v_total_settled
            ),
            'details', jsonb_build_object(
                'settled', v_settled,
                'flagged', v_flagged
            )
        );
    END IF;

    IF _idempotency_key IS NOT NULL AND length(btrim(_idempotency_key)) > 0 THEN
        INSERT INTO public.idempotency_records (
            organization_id,
            scope,
            idempotency_key,
            response_payload,
            created_by
        )
        VALUES (
            _org_id,
            'auto-settle',
            _idempotency_key,
            v_result,
            _supervisor_id
        );
    END IF;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.settle_work_entries_atomic(UUID, UUID, UUID, BOOLEAN, TEXT, NUMERIC, DATE, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_work_entries_atomic(UUID, UUID, UUID, BOOLEAN, TEXT, NUMERIC, DATE, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- 6. Fix attendance RLS policy (profiles.user_id = auth.uid(), not profiles.id)
-- -----------------------------------------------------------------------------
DO $$
BEGIN
    IF to_regclass('public.attendance') IS NOT NULL THEN
        DROP POLICY IF EXISTS "Org members manage attendance" ON public.attendance;
        CREATE POLICY "Org members manage attendance" ON public.attendance
            FOR ALL USING (
                organization_id = (
                    SELECT organization_id
                    FROM public.profiles
                    WHERE user_id = auth.uid()
                    LIMIT 1
                )
                AND (
                    public.has_role(auth.uid(), 'admin')
                    OR public.has_role(auth.uid(), 'supervisor')
                    OR public.has_role(auth.uid(), 'superadmin')
                )
            )
            WITH CHECK (
                organization_id = (
                    SELECT organization_id
                    FROM public.profiles
                    WHERE user_id = auth.uid()
                    LIMIT 1
                )
                AND (
                    public.has_role(auth.uid(), 'admin')
                    OR public.has_role(auth.uid(), 'supervisor')
                    OR public.has_role(auth.uid(), 'superadmin')
                )
            );
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 7. Composite indexes for settlement, audit, trash, project & offline queries
-- -----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_work_entries_org_status_payment
    ON public.work_entries (organization_id, status, payment_id)
    WHERE COALESCE(is_deleted, FALSE) = FALSE;

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created
    ON public.audit_logs (organization_id, created_at DESC);

DO $$
BEGIN
    IF to_regclass('public.trash') IS NOT NULL THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_trash_org_deleted_at ON public.trash (organization_id, deleted_at DESC)';
    END IF;
    IF to_regclass('public.projects') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'is_deleted'
        ) THEN
            EXECUTE 'CREATE INDEX IF NOT EXISTS idx_projects_org_active ON public.projects (organization_id) WHERE COALESCE(is_deleted, FALSE) = FALSE';
        ELSE
            EXECUTE 'CREATE INDEX IF NOT EXISTS idx_projects_org_active ON public.projects (organization_id)';
        END IF;
    END IF;
    IF to_regclass('public.work_claims') IS NOT NULL THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_work_claims_labourer_status_date ON public.work_claims (labourer_id, status, date)';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- =============================================================================
-- ROLLBACK (manual, non-destructive to existing business data)
-- Run ONLY if rolling back Phase 2A backend code as well:
--
--   BEGIN;
--   DROP FUNCTION IF EXISTS public.settle_work_entries_atomic(UUID, UUID, UUID, BOOLEAN, TEXT, NUMERIC, DATE, TEXT);
--   DROP INDEX IF EXISTS public.idx_work_entries_org_status_payment;
--   DROP INDEX IF EXISTS public.idx_audit_logs_org_created;
--   DROP INDEX IF EXISTS public.idx_trash_org_deleted_at;
--   DROP INDEX IF EXISTS public.idx_projects_org_active;
--   DROP INDEX IF EXISTS public.idx_work_claims_labourer_status_date;
--   DROP INDEX IF EXISTS public.uq_work_entries_org_idempotency;
--   DROP INDEX IF EXISTS public.uq_payments_org_idempotency;
--   DROP TABLE IF EXISTS public.idempotency_records;
--   -- Optional (only if you want to drop the nullable columns; safe to keep):
--   -- ALTER TABLE public.work_entries DROP COLUMN IF EXISTS idempotency_key;
--   -- ALTER TABLE public.payments DROP COLUMN IF EXISTS idempotency_key;
--   NOTIFY pgrst, 'reload schema';
--   COMMIT;
-- =============================================================================

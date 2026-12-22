-- ShramFlow Security & Schema Integrity Remediation Migration
-- Generated: 2026-12-22
-- Review carefully against your live Supabase database before applying.

-- 1. Ensure edit_history table exists with organization scoping and RLS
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
    FOR SELECT USING (
        organization_id = (SELECT organization_id FROM public.profiles WHERE user_id = auth.uid() LIMIT 1)
        AND (
            public.has_role(auth.uid(), 'supervisor')
            OR public.has_role(auth.uid(), 'admin')
            OR public.has_role(auth.uid(), 'superadmin')
        )
    );

-- 2. Enable RLS on trash table (org-scoped)
ALTER TABLE public.trash ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Org supervisors manage trash" ON public.trash;
CREATE POLICY "Org supervisors manage trash" ON public.trash
    FOR ALL USING (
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

-- 3. Remove overly permissive policies created by emergency unlock scripts (if present)
--    and restore scoped self-read policies so login role/profile lookup works securely.
DROP POLICY IF EXISTS "Enable all access for authenticated users" ON public.profiles;
DROP POLICY IF EXISTS "Enable all access for authenticated users" ON public.user_roles;
DROP POLICY IF EXISTS "Allow read for all" ON public.user_roles;
DROP POLICY IF EXISTS "Allow read for all" ON public.profiles;
DROP POLICY IF EXISTS "fast_read_access" ON public.user_roles;
DROP POLICY IF EXISTS "Unblock read access" ON public.user_roles;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own role" ON public.user_roles;
CREATE POLICY "Users can view their own role" ON public.user_roles
    FOR SELECT TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
CREATE POLICY "Users can view own profile" ON public.profiles
    FOR SELECT TO authenticated
    USING (auth.uid() = user_id);

-- 4. Prevent users from changing their own organization_id in profiles
CREATE OR REPLACE FUNCTION public.prevent_profile_org_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
    IF auth.role() = 'authenticated' AND NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
        RAISE EXCEPTION 'Users cannot modify their own organization_id';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_profile_org_change ON public.profiles;
CREATE TRIGGER trg_prevent_profile_org_change
    BEFORE UPDATE ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION public.prevent_profile_org_change();

-- 5. Lock down handle_new_user so public signups cannot self-assign role or arbitrary organization_id
--    Server-side admin creation sets profiles.organization_id and user_roles directly using service role.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO public.profiles (user_id, full_name, organization_id)
    VALUES (
        NEW.id,
        COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', 'New User'),
        NULL
    )
    ON CONFLICT (user_id) DO NOTHING;

    INSERT INTO public.user_roles (user_id, role)
    VALUES (NEW.id, 'labour')
    ON CONFLICT (user_id, role) DO NOTHING;

    RETURN NEW;
END;
$$;

-- 6. Ensure payments table has columns used by paymentController (idempotent)
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES public.projects(id) ON DELETE SET NULL;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS payment_verified_at TIMESTAMPTZ;

-- 7. Performance indexes for multi-tenant queries
CREATE INDEX IF NOT EXISTS idx_work_entries_org ON public.work_entries(organization_id);
CREATE INDEX IF NOT EXISTS idx_work_entries_org_date ON public.work_entries(organization_id, date);
CREATE INDEX IF NOT EXISTS idx_labourers_org ON public.labourers(organization_id);
CREATE INDEX IF NOT EXISTS idx_payments_org ON public.payments(organization_id);
CREATE INDEX IF NOT EXISTS idx_edit_history_org_entity ON public.edit_history(organization_id, entity_type, entity_id);

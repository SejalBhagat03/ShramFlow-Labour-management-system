import { supabase } from '@/api/supabase';
import { User } from '@/features/auth/models/User';

/**
 * AuthService
 * Resolves role and organization_id strictly from DB tables (user_roles / profiles),
 * never from user-writable auth.user_metadata.
 */
export const authService = {
    async getSession() {
        const { data, error } = await supabase.auth.getSession();
        if (error) throw error;
        return data.session;
    },

    async getUserProfile(userId, sessionUser = null) {
        try {
            const [profileRes, roleRes] = await Promise.all([
                supabase.from('profiles').select('*').eq('user_id', userId).maybeSingle(),
                supabase.from('user_roles').select('role').eq('user_id', userId)
            ]);

            if (profileRes.error) {
                throw profileRes.error;
            }
            if (roleRes.error) {
                throw roleRes.error;
            }

            const profile = profileRes.data;
            const roles = (roleRes.data || []).map((r) => r.role).filter(Boolean);
            const resolvedRole = roles.includes('superadmin')
                ? 'superadmin'
                : (roles[0] || null);

            return new User({
                id: userId,
                email: profile?.email || sessionUser?.email || '',
                name: profile?.full_name || profile?.name || sessionUser?.user_metadata?.full_name || 'User',
                role: resolvedRole,
                phone: profile?.phone || sessionUser?.user_metadata?.phone || '',
                avatar_url: profile?.avatar_url || '',
                organization_id: profile?.organization_id || null
            });
        } catch (err) {
            if (import.meta.env.DEV) console.error(`[authService] Profile fetch failed: ${err.message}`);
            throw err;
        }
    },

    async signOut() {
        await supabase.auth.signOut();
    },

    onAuthStateChange(callback) {
        const { data: { subscription } } = supabase.auth.onAuthStateChange(callback);
        return subscription;
    }
};

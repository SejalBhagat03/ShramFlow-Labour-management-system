import { useEffect, useState, useRef, useCallback } from 'react';
import { AuthContext } from './AuthContext';
import { supabase } from '@/api/supabase';
import { authService } from '@/features/auth/services/authService';
import { API_BASE } from '@/api/api';

const CHAT_HISTORY_KEY = 'shramflow_chat_history';

function withTimeout(promise, ms, message) {
    let timerId;
    const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timerId));
}

export function AuthProvider({ children }) {
    const [user, setUser] = useState(null);
    const [session, setSession] = useState(null);
    const [isLoading, setIsLoading] = useState(true);
    const userRef = useRef(null);

    useEffect(() => {
        userRef.current = user;
    }, [user]);

    useEffect(() => {
        let mounted = true;
        let lastUserId = null;
        const loadingUsers = new Set();

        const syncProfile = async (activeSession) => {
            if (!mounted || !activeSession?.user) return;

            const userId = activeSession.user.id;
            if (loadingUsers.has(userId)) return;

            if (lastUserId === userId && userRef.current && !userRef.current.isFallback) return;

            loadingUsers.add(userId);
            lastUserId = userId;

            try {
                // Always resolve role & organization_id from DB tables, never write/trust user_metadata for authz
                const profile = await authService.getUserProfile(userId, activeSession.user);
                if (mounted) {
                    setUser(profile);
                }
            } catch (err) {
                if (import.meta.env.DEV) console.log(`[AuthContext] Background sync skipped: ${err.message}`);
            } finally {
                loadingUsers.delete(userId);
                if (mounted) setIsLoading(false);
            }
        };

        const handleAuthState = async (activeSession) => {
            if (!mounted) return;

            setSession(activeSession);
            if (!activeSession?.user) {
                setUser(null);
                setIsLoading(false);
                return;
            }

            // Neutral optimistic placeholder until DB confirms actual role & org
            const meta = activeSession.user.user_metadata || {};
            const optimisticProfile = {
                id: activeSession.user.id,
                email: activeSession.user.email,
                name: meta.full_name || meta.name || 'User',
                role: null,
                organization_id: null,
                isFallback: true
            };

            setUser(optimisticProfile);
            setIsLoading(false);
            syncProfile(activeSession);
        };

        const attemptRecovery = async () => {
            if (!mounted) return;
            try {
                const { data: { session: localSession } } = await supabase.auth.getSession();
                if (localSession) {
                    await handleAuthState(localSession);
                } else {
                    setIsLoading(false);
                }
            } catch {
                if (mounted) setIsLoading(false);
            }
        };

        const init = async () => {
            try {
                const activeSession = await withTimeout(
                    authService.getSession(),
                    3000,
                    'session fetch timeout'
                );
                await handleAuthState(activeSession);
            } catch (err) {
                if (navigator.onLine && !err.message.includes('timeout')) {
                    console.warn(`[AuthContext] Init session check failed: ${err.message}`);
                }
                if (mounted) {
                    await attemptRecovery();
                }
            }
        };

        init();

        const { data: listener } = supabase.auth.onAuthStateChange(
            async (event, activeSession) => {
                if (event === 'SIGNED_OUT') {
                    lastUserId = null;
                    setUser(null);
                    setSession(null);
                    setIsLoading(false);
                } else if (event === 'SIGNED_IN' || event === 'USER_UPDATED' || event === 'TOKEN_REFRESHED') {
                    setSession(activeSession);
                    const currentUser = userRef.current;
                    if (!currentUser || currentUser.isFallback || (activeSession?.user && activeSession.user.id !== currentUser.id)) {
                        await handleAuthState(activeSession);
                    }
                }
            }
        );

        return () => {
            mounted = false;
            listener.subscription.unsubscribe();
        };
    }, []);

    const login = async (identifier, password) => {
        try {
            return await withTimeout(
                supabase.auth.signInWithPassword({ email: identifier, password }),
                20000,
                'login timeout'
            );
        } catch (err) {
            console.error('[AuthContext] login failed or timed out:', err.message);
            return { error: err };
        }
    };

    const signup = async (email, password, fullName = '', phone = '') => {
        try {
            const response = await withTimeout(
                fetch(`${API_BASE}/api/auth/register-supervisor`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email, password, fullName, phone })
                }),
                30000,
                'signup timeout'
            );

            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                return { error: new Error(data.error || 'Signup failed. Please try again.') };
            }

            return { data, error: null };
        } catch (err) {
            console.error('[AuthContext] signup failed or timed out:', err.message);
            return { error: err };
        }
    };

    const logout = useCallback(async () => {
        try {
            await authService.signOut();
        } catch (err) {
            console.warn('[AuthContext] Remote signOut failed, clearing local session:', err.message);
        } finally {
            localStorage.removeItem(CHAT_HISTORY_KEY);
            setUser(null);
            setSession(null);
        }
    }, []);

    return (
        <AuthContext.Provider
            value={{
                user,
                isAuthenticated: !!user,
                session,
                isLoading,
                login,
                signup,
                logout
            }}
        >
            {children}
        </AuthContext.Provider>
    );
}

// No default export of Context to prevent Vite HMR incompatibility

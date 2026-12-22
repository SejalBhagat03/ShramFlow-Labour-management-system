/**
 * Centralized API configuration for ShramFlow.
 * In production (e.g., Vercel), set VITE_API_BASE_URL to your deployed backend URL.
 */
const configuredBase = import.meta.env.VITE_API_BASE_URL;
export const API_BASE = configuredBase
    ? configuredBase.replace(/\/+$/, '')
    : (import.meta.env.DEV ? 'http://localhost:5001' : '');

if (!API_BASE && import.meta.env.PROD) {
    console.error('[API Config] VITE_API_BASE_URL is not configured for production build.');
}

/**
 * Helper to ensure URLs don't have double slashes
 */
export const getApiUrl = (path) => {
    const cleanPath = path.startsWith('/') ? path.substring(1) : path;
    return `${API_BASE}/api/${cleanPath}`;
};

export default API_BASE;

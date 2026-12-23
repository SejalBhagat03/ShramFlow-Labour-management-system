const { z } = require('zod');

const envSchema = z.object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
    SUPABASE_URL: z.string().trim().min(1, 'SUPABASE_URL is required').refine(
        (val) => /^https?:\/\//i.test(val),
        'SUPABASE_URL must start with http:// or https://'
    ),
    SUPABASE_SERVICE_ROLE_KEY: z.string().trim().min(1, 'SUPABASE_SERVICE_ROLE_KEY is required'),
    FRONTEND_URL: z.string().optional(),
    GEMINI_API_KEY: z.string().optional(),
    RAZORPAY_KEY_ID: z.string().optional(),
    RAZORPAY_KEY_SECRET: z.string().optional(),
});

/**
 * Validates required environment variables strictly and collects warnings
 * for optional integration credentials (Gemini, Razorpay, FRONTEND_URL).
 */
function validateEnv(rawEnv = process.env) {
    const parsed = envSchema.safeParse(rawEnv);
    if (!parsed.success) {
        const issues = parsed.error.issues.map(i => `${i.path.join('.') || 'env'}: ${i.message}`);
        const err = new Error(`Invalid environment configuration: ${issues.join('; ')}`);
        err.code = 'INVALID_ENV';
        err.issues = issues;
        throw err;
    }

    const env = parsed.data;
    const warnings = [];

    if (!env.GEMINI_API_KEY) {
        warnings.push('GEMINI_API_KEY is not set; AI chat, translation, and AI OCR parsing will return 503.');
    }
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        warnings.push('RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET not fully set; online Razorpay checkout endpoints will be unavailable.');
    }
    if (env.NODE_ENV === 'production' && !env.FRONTEND_URL) {
        warnings.push('FRONTEND_URL is not set in production; browser CORS requests will be rejected.');
    }

    return { env, warnings };
}

module.exports = { envSchema, validateEnv };

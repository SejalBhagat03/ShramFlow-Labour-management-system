const IST_TIMEZONE = 'Asia/Kolkata';

/**
 * Returns a YYYY-MM-DD calendar date string in India Standard Time (Asia/Kolkata).
 * Avoids off-by-one UTC date bugs between 00:00 and 05:30 IST.
 */
function getISTDateString(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) {
        return new Intl.DateTimeFormat('en-CA', { timeZone: IST_TIMEZONE }).format(new Date());
    }
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: IST_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(d);
}

/**
 * Escapes a single CSV cell value and neutralizes spreadsheet formula injection.
 */
function escapeCsvCell(value) {
    let str = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
    }
    const escaped = str.replace(/"/g, '""');
    return `"${escaped}"`;
}

/**
 * Parses and clamps pagination query params into safe positive integers and Supabase range bounds.
 */
function clampPagination(rawPage, rawLimit, defaultLimit = 10, maxLimit = 100) {
    const parsedPage = Number.parseInt(rawPage, 10);
    const parsedLimit = Number.parseInt(rawLimit, 10);

    const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
    const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
        ? Math.min(parsedLimit, maxLimit)
        : defaultLimit;

    const from = (page - 1) * limit;
    const to = from + limit - 1;
    return { page, limit, from, to };
}

/**
 * Parses a strictly positive finite number (rejects NaN, Infinity, <= 0, and non-numeric strings).
 */
function parsePositiveAmount(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'boolean') return null;
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return null;
    return num;
}

/**
 * Converts a numeric rupee value into integer paise using Math.round to prevent
 * IEEE-754 floating-point drift (e.g. 0.1 + 0.2 !== 0.3).
 * Returns null for non-finite or non-numeric inputs.
 */
function toPaise(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    return Math.round((num + Number.EPSILON) * 100);
}

/**
 * Converts integer paise back to a 2-decimal rupee number.
 */
function fromPaise(paise) {
    if (!Number.isFinite(paise)) return null;
    return Number((Math.round(paise) / 100).toFixed(2));
}

/**
 * Computes volume * rate rounded to exact integer paise and returned as rupees.
 * Returns null if either input is non-finite or negative.
 */
function calculateAmount(volume, rate) {
    if (volume === null || volume === undefined || volume === '' || typeof volume === 'boolean') return null;
    if (rate === null || rate === undefined || rate === '' || typeof rate === 'boolean') return null;
    const v = Number(volume);
    const r = Number(rate);
    if (!Number.isFinite(v) || !Number.isFinite(r) || v < 0 || r < 0) return null;
    const paise = Math.round((v * r + Number.EPSILON) * 100);
    if (!Number.isSafeInteger(paise)) return null;
    return fromPaise(paise);
}

const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:/-]+$/;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/**
 * Validates and normalizes an idempotency key from header or body.
 * Returns { key: string | null, error: string | null }.
 */
function parseIdempotencyKey(rawKey) {
    if (rawKey === undefined || rawKey === null || rawKey === '') {
        return { key: null, error: null };
    }
    if (typeof rawKey !== 'string') {
        return { key: null, error: 'Idempotency-Key must be a string' };
    }
    const trimmed = rawKey.trim();
    if (!trimmed) return { key: null, error: null };
    if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
        return { key: null, error: `Idempotency-Key exceeds max length of ${MAX_IDEMPOTENCY_KEY_LENGTH}` };
    }
    if (!IDEMPOTENCY_KEY_REGEX.test(trimmed)) {
        return { key: null, error: 'Idempotency-Key contains invalid characters' };
    }
    return { key: trimmed, error: null };
}

/**
 * Extracts and validates Idempotency-Key from request header (preferred) or body fallback.
 */
function extractIdempotencyKey(req, bodyFallback) {
    const headerVal = req?.headers?.['idempotency-key'];
    const raw = headerVal !== undefined ? headerVal : bodyFallback;
    return parseIdempotencyKey(raw);
}

/**
 * Extracts optional optimistic-concurrency timestamp from If-Match header or body expected_updated_at.
 * Returns { expectedUpdatedAt: string | null, error: string | null }.
 */
function extractExpectedUpdatedAt(req) {
    const ifMatch = req?.headers?.['if-match'];
    const raw = ifMatch !== undefined ? ifMatch : req?.body?.expected_updated_at;
    if (raw === undefined || raw === null || raw === '') {
        return { expectedUpdatedAt: null, error: null };
    }
    if (typeof raw !== 'string') {
        return { expectedUpdatedAt: null, error: 'expected_updated_at / If-Match must be a string timestamp' };
    }
    const cleaned = raw.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
    const parsed = Date.parse(cleaned);
    if (Number.isNaN(parsed)) {
        return { expectedUpdatedAt: null, error: 'expected_updated_at / If-Match must be a valid ISO timestamp' };
    }
    return { expectedUpdatedAt: cleaned, error: null };
}

/**
 * Picks only allowlisted own properties whose value is not undefined.
 */
function pickFields(source, allowedKeys) {
    const result = {};
    if (!source || typeof source !== 'object') return result;
    for (const key of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
            result[key] = source[key];
        }
    }
    return result;
}

/**
 * Safely extracts and parses a JSON array from LLM output that may contain markdown fences or prose.
 */
function extractJsonArray(text) {
    if (typeof text !== 'string') return null;
    const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start === -1 || end === -1 || end < start) return null;
    try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Escapes triple-quotes/backticks used as prompt delimiters so untrusted text cannot easily break framing.
 */
function sanitizePromptText(value, maxLength = 8000) {
    const str = String(value ?? '').slice(0, maxLength);
    return str.replace(/"""/g, '\\"\\"\\"');
}

module.exports = {
    IST_TIMEZONE,
    getISTDateString,
    escapeCsvCell,
    clampPagination,
    parsePositiveAmount,
    toPaise,
    fromPaise,
    calculateAmount,
    parseIdempotencyKey,
    extractIdempotencyKey,
    extractExpectedUpdatedAt,
    pickFields,
    extractJsonArray,
    sanitizePromptText
};

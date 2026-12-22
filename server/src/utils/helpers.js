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
    pickFields,
    extractJsonArray,
    sanitizePromptText
};

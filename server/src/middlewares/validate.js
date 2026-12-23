const AppError = require('../core/AppError');

function formatIssues(source, issues) {
    return issues.map((issue) => ({
        location: source,
        path: issue.path.join('.'),
        message: issue.message
    }));
}

/**
 * Express 5-safe Zod validation middleware.
 * Note: req.query is getter-only in Express 5, so validated query/params are
 * attached to req.validatedQuery and req.validatedParams without throwing.
 */
function validate({ body, query, params } = {}) {
    return (req, _res, next) => {
        const allIssues = [];

        if (params) {
            const parsed = params.safeParse(req.params);
            if (!parsed.success) {
                allIssues.push(...formatIssues('params', parsed.error.issues));
            } else {
                req.validatedParams = parsed.data;
            }
        }

        if (query) {
            const parsed = query.safeParse(req.query);
            if (!parsed.success) {
                allIssues.push(...formatIssues('query', parsed.error.issues));
            } else {
                req.validatedQuery = parsed.data;
            }
        }

        if (body) {
            const parsed = body.safeParse(req.body ?? {});
            if (!parsed.success) {
                allIssues.push(...formatIssues('body', parsed.error.issues));
            } else {
                req.body = parsed.data;
            }
        }

        if (allIssues.length > 0) {
            const first = allIssues[0];
            const message = first.path
                ? `Validation failed: ${first.path} - ${first.message}`
                : `Validation failed: ${first.message}`;
            return next(AppError.badRequest(message, 'VALIDATION_ERROR', allIssues));
        }

        next();
    };
}

module.exports = { validate };

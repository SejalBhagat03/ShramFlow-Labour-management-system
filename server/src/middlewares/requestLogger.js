const crypto = require('crypto');
const { logger } = require('../utils/logger');

const REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

function resolveRequestId(req) {
    const incoming = req.headers['x-request-id'];
    if (typeof incoming === 'string' && REQUEST_ID_REGEX.test(incoming.trim())) {
        return incoming.trim();
    }
    return crypto.randomUUID();
}

function requestLogger(req, res, next) {
    const requestId = resolveRequestId(req);
    const startNs = process.hrtime.bigint();

    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    req.log = logger.child({ requestId });

    res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        const cleanPath = (req.originalUrl || req.url || '').split('?')[0];
        const statusCode = res.statusCode;

        const meta = {
            method: req.method,
            path: cleanPath,
            statusCode,
            durationMs: Number(durationMs.toFixed(2)),
            orgId: req.orgId || null,
            userId: req.user?.id || null
        };

        if (cleanPath === '/api/health' && statusCode < 400) {
            req.log.debug(meta, 'http_request');
        } else if (statusCode >= 500) {
            req.log.error(meta, 'http_request');
        } else if (statusCode >= 400) {
            req.log.warn(meta, 'http_request');
        } else {
            req.log.info(meta, 'http_request');
        }
    });

    next();
}

module.exports = { requestLogger, resolveRequestId };

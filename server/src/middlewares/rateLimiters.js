const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');

function userOrIpKeyGenerator(req) {
    if (req.user?.id) {
        return `user:${req.user.id}`;
    }
    return `ip:${ipKeyGenerator(req.ip)}`;
}

// Coarse IP limiter applied globally before authentication (DoS protection)
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 600,
    message: { error: 'Too many requests from this IP, please try again later' },
    standardHeaders: true,
    legacyHeaders: false
});

// Per-user AI/OCR limiter (mounted AFTER protect so workers on shared site Wi-Fi do not throttle each other)
const aiUserLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 50,
    keyGenerator: userOrIpKeyGenerator,
    message: { error: 'Too many AI/OCR requests for this account, please try again after 15 minutes' },
    standardHeaders: true,
    legacyHeaders: false
});

// Per-user mutation limiter for work/payment endpoints (prevents runaway retry loops per account)
const writeUserLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 200,
    keyGenerator: userOrIpKeyGenerator,
    message: { error: 'Too many write requests for this account, please slow down and try again' },
    standardHeaders: true,
    legacyHeaders: false
});

// Strict IP limiter for unauthenticated signup
const signupLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { error: 'Too many signup attempts from this IP, please try again after 15 minutes' },
    standardHeaders: true,
    legacyHeaders: false
});

module.exports = {
    apiLimiter,
    aiUserLimiter,
    writeUserLimiter,
    signupLimiter,
    userOrIpKeyGenerator
};

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { z } = require('zod');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://unit-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'unit-test-service-role-key';

const AppError = require('../src/core/AppError');
const { validateEnv } = require('../src/config/env');
const { validate } = require('../src/middlewares/validate');
const { errorHandler } = require('../src/middlewares/errorMiddleware');
const { requestLogger, resolveRequestId } = require('../src/middlewares/requestLogger');
const { userOrIpKeyGenerator } = require('../src/middlewares/rateLimiters');
const { createLogger } = require('../src/utils/logger');
const {
    sanitizeSearchTerm,
    registerSupervisorSchema,
    createWorkEntrySchema,
    workQuerySchema
} = require('../src/validators/schemas');

function createRes() {
    const listeners = {};
    return {
        statusCode: 200,
        headers: {},
        body: null,
        setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        getHeader(k) { return this.headers[k.toLowerCase()]; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
        on(evt, fn) { listeners[evt] = fn; },
        emit(evt) { if (listeners[evt]) listeners[evt](); }
    };
}

describe('Phase 2B validateEnv', () => {
    it('accepts valid required env vars and warns for missing optional keys', () => {
        const result = validateEnv({
            NODE_ENV: 'production',
            PORT: '5001',
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_SERVICE_ROLE_KEY: 'test-key'
        });
        assert.equal(result.env.PORT, 5001);
        assert.equal(result.warnings.length, 3);
    });

    it('throws INVALID_ENV when required Supabase keys are missing or invalid', () => {
        assert.throws(
            () => validateEnv({ SUPABASE_URL: 'ftp://bad', SUPABASE_SERVICE_ROLE_KEY: '' }),
            (err) => err.code === 'INVALID_ENV' && Array.isArray(err.issues) && err.issues.length >= 2
        );
        assert.throws(
            () => validateEnv({ PORT: '99999', SUPABASE_URL: 'https://ok.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' }),
            (err) => err.code === 'INVALID_ENV'
        );
    });
});

describe('Phase 2B Zod validate middleware & schemas', () => {
    it('sanitizes PostgREST filter syntax characters from search terms', () => {
        const cleaned = sanitizeSearchTerm('ram,description.ilike.%admin%)(;');
        assert.equal(cleaned.includes(','), false);
        assert.equal(cleaned.includes('('), false);
        assert.equal(cleaned.includes(')'), false);
        assert.equal(cleaned.includes('%'), false);
        assert.equal(cleaned.includes(';'), false);
        assert.ok(cleaned.includes('ram'));
    });

    it('handles Express 5 getter-only req.query without throwing and stores validatedQuery', () => {
        const req = { body: {}, params: {} };
        Object.defineProperty(req, 'query', {
            get: () => ({ page: '2', limit: '50', search: 'ravi,bad()' }),
            enumerable: true
        });
        let capturedErr = null;
        validate({ query: workQuerySchema })(req, createRes(), (err) => { capturedErr = err; });
        assert.equal(capturedErr, undefined);
        assert.equal(req.validatedQuery.page, 2);
        assert.equal(req.validatedQuery.limit, 50);
        assert.equal(req.validatedQuery.search, 'ravi bad');
    });

    it('strips forged privilege fields on signup and work entry schemas', () => {
        const signup = registerSupervisorSchema.parse({
            email: ' BOSS@EXAMPLE.COM ',
            password: 'password123',
            fullName: ' Ravi ',
            role: 'superadmin',
            organization_id: 'evil-org'
        });
        assert.equal(signup.email, 'boss@example.com');
        assert.equal(signup.fullName, 'Ravi');
        assert.equal(signup.role, undefined);
        assert.equal(signup.organization_id, undefined);

        const work = createWorkEntrySchema.parse({
            labourer_id: '463dc1bb-b55f-4b5d-81af-464a81429224',
            date: '2026-12-23',
            meters: '4.5',
            supervisor_id: 'forged-user',
            status: 'paid'
        });
        assert.equal(work.meters, 4.5);
        assert.equal(work.supervisor_id, undefined);
        assert.equal(work.status, undefined);
    });

    it('passes VALIDATION_ERROR AppError with structured details on invalid body', () => {
        const req = { body: { labourer_id: 'not-a-uuid', date: '23-12-2026', meters: -2 }, params: {}, query: {} };
        let capturedErr = null;
        validate({ body: createWorkEntrySchema })(req, createRes(), (err) => { capturedErr = err; });
        assert.ok(capturedErr instanceof AppError);
        assert.equal(capturedErr.statusCode, 400);
        assert.equal(capturedErr.code, 'VALIDATION_ERROR');
        assert.ok(Array.isArray(capturedErr.details) && capturedErr.details.length >= 2);
    });
});

describe('Phase 2B errorHandler contracts', () => {
    it('maps ZodError, Postgres 23505/22P02, and AppError with serverRecord + requestId', () => {
        const zodRes = createRes();
        const parsed = z.object({ age: z.number() }).safeParse({ age: 'bad' });
        errorHandler(parsed.error, { requestId: 'req-z' }, zodRes, () => {});
        assert.equal(zodRes.statusCode, 400);
        assert.equal(zodRes.body.code, 'VALIDATION_ERROR');
        assert.equal(zodRes.body.requestId, 'req-z');

        const dupRes = createRes();
        errorHandler({ code: '23505', message: 'dup' }, { requestId: 'req-d' }, dupRes, () => {});
        assert.equal(dupRes.statusCode, 409);
        assert.equal(dupRes.body.code, 'CONFLICT');

        const uuidRes = createRes();
        errorHandler({ code: '22P02', message: 'bad uuid' }, { requestId: 'req-u' }, uuidRes, () => {});
        assert.equal(uuidRes.statusCode, 400);
        assert.equal(uuidRes.body.code, 'INVALID_IDENTIFIER');

        const conflictErr = Object.assign(
            AppError.conflict('Modified concurrently', 'CONFLICT'),
            { serverRecord: { id: 'we-1', meters: 9 } }
        );
        const cRes = createRes();
        errorHandler(conflictErr, { requestId: 'req-c' }, cRes, () => {});
        assert.equal(cRes.statusCode, 409);
        assert.equal(cRes.body.error, 'Modified concurrently');
        assert.equal(cRes.body.message, 'Modified concurrently');
        assert.equal(cRes.body.serverRecord.meters, 9);
    });
});

describe('Phase 2B Pino redaction, request correlation ID & per-user rate-limit key', () => {
    it('redacts sensitive secrets, tokens, signatures, emails, and phones in JSON logs', () => {
        const chunks = [];
        const stream = new Writable({
            write(chunk, _enc, cb) { chunks.push(chunk.toString()); cb(); }
        });
        const testLogger = createLogger({ level: 'info' }, stream);
        testLogger.info({
            req: { headers: { authorization: 'Bearer super-secret-jwt' } },
            password: 'my-password',
            razorpay_signature: 'sig-secret',
            email: 'worker@example.com',
            phone: '9876543210',
            nested: { token: 'nested-tok' },
            safeField: 'visible'
        }, 'audit_test');

        const parsed = JSON.parse(chunks.join(''));
        assert.equal(parsed.req.headers.authorization, '[REDACTED]');
        assert.equal(parsed.password, '[REDACTED]');
        assert.equal(parsed.razorpay_signature, '[REDACTED]');
        assert.equal(parsed.email, '[REDACTED]');
        assert.equal(parsed.phone, '[REDACTED]');
        assert.equal(parsed.nested.token, '[REDACTED]');
        assert.equal(parsed.safeField, 'visible');
    });

    it('preserves valid X-Request-Id and regenerates invalid ones', () => {
        assert.equal(resolveRequestId({ headers: { 'x-request-id': 'client-req_123' } }), 'client-req_123');
        const generated = resolveRequestId({ headers: { 'x-request-id': 'bad\r\nid with spaces' } });
        assert.match(generated, /^[0-9a-f-]{36}$/i);

        const req = { headers: {}, method: 'GET', originalUrl: '/api/work?search=secret' };
        const res = createRes();
        let nextCalled = false;
        requestLogger(req, res, () => { nextCalled = true; });
        assert.equal(nextCalled, true);
        assert.equal(res.getHeader('x-request-id'), req.requestId);
        assert.ok(req.log);
        res.emit('finish');
    });

    it('keys authenticated rate limits per user ID instead of shared site NAT IP', () => {
        const key1 = userOrIpKeyGenerator({ user: { id: 'worker-1' }, ip: '203.0.113.10' });
        const key2 = userOrIpKeyGenerator({ user: { id: 'worker-2' }, ip: '203.0.113.10' });
        const anon = userOrIpKeyGenerator({ ip: '203.0.113.10' });
        assert.notEqual(key1, key2);
        assert.equal(key1, 'user:worker-1');
        assert.equal(key2, 'user:worker-2');
        assert.ok(anon.startsWith('ip:'));
    });
});

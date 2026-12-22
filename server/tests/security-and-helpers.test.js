const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// Ensure config/supabase initializes cleanly without real secrets during unit tests
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://unit-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'unit-test-service-role-key';

const {
    getISTDateString,
    escapeCsvCell,
    clampPagination,
    parsePositiveAmount,
    pickFields,
    extractJsonArray,
    sanitizePromptText
} = require('../src/utils/helpers');
const AppError = require('../src/core/AppError');
const { errorHandler } = require('../src/middlewares/errorMiddleware');
const supabase = require('../src/config/supabase');
const { protect, authorize } = require('../src/middlewares/authMiddleware');
const { _verifyRazorpaySignature } = require('../src/controllers/paymentController');

function createMockRes() {
    const res = {
        statusCode: 200,
        body: undefined,
        headersSent: false,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
    return res;
}

describe('helpers', () => {
    it('formats UTC timestamps around midnight into IST calendar date', () => {
        // 2026-12-21T20:00:00Z is 2026-12-22 01:30 IST
        assert.equal(getISTDateString(new Date('2026-12-21T20:00:00Z')), '2026-12-22');
        assert.equal(getISTDateString(new Date('2026-12-22T12:00:00Z')), '2026-12-22');
    });

    it('escapes quotes and neutralizes CSV formula injection', () => {
        assert.equal(escapeCsvCell('=CMD("calc")'), '"\'=CMD(""calc"")"');
        assert.equal(escapeCsvCell('+100'), '"\'+100"');
        assert.equal(escapeCsvCell('-50'), '"\'-50"');
        assert.equal(escapeCsvCell('@SUM(A1)'), '"\'@SUM(A1)"');
        assert.equal(escapeCsvCell('Normal "Site"'), '"Normal ""Site"""');
        assert.equal(escapeCsvCell(null), '""');
    });

    it('clamps invalid or oversized pagination values', () => {
        assert.deepEqual(clampPagination('0', '-5', 10, 100), { page: 1, limit: 10, from: 0, to: 9 });
        assert.deepEqual(clampPagination('2', '9999', 10, 100), { page: 2, limit: 100, from: 100, to: 199 });
        assert.deepEqual(clampPagination('3', '25', 10, 100), { page: 3, limit: 25, from: 50, to: 74 });
    });

    it('validates strictly positive finite amounts', () => {
        assert.equal(parsePositiveAmount(100), 100);
        assert.equal(parsePositiveAmount('42.5'), 42.5);
        assert.equal(parsePositiveAmount('abc'), null);
        assert.equal(parsePositiveAmount(0), null);
        assert.equal(parsePositiveAmount(-10), null);
        assert.equal(parsePositiveAmount(Infinity), null);
        assert.equal(parsePositiveAmount(true), null);
    });

    it('allowlists only permitted own fields', () => {
        const picked = pickFields(
            { name: 'Ravi', status: 'paid', organization_id: 'evil', extra: undefined },
            ['name', 'phone', 'extra']
        );
        assert.deepEqual(picked, { name: 'Ravi' });
    });

    it('extracts JSON array from fenced or noisy LLM output', () => {
        assert.deepEqual(extractJsonArray('Here:\n```json\n[{"a":1}]\n```'), [{ a: 1 }]);
        assert.equal(extractJsonArray('not json'), null);
        assert.equal(extractJsonArray('{"not":"array"}'), null);
    });

    it('sanitizes prompt delimiters and caps length', () => {
        const out = sanitizePromptText('hello """ world', 100);
        assert.ok(!out.includes('"""'));
        assert.equal(sanitizePromptText('a'.repeat(50), 10).length, 10);
    });
});

describe('errorHandler', () => {
    it('uses numeric statusCode from AppError instead of string status', () => {
        const err = new AppError('Bad input', 400);
        const res = createMockRes();
        errorHandler(err, {}, res, () => {});
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.message, 'Bad input');
    });

    it('maps Multer LIMIT_FILE_SIZE to 413', () => {
        const err = Object.assign(new Error('File too large'), { name: 'MulterError', code: 'LIMIT_FILE_SIZE' });
        const res = createMockRes();
        errorHandler(err, {}, res, () => {});
        assert.equal(res.statusCode, 413);
    });

    it('maps PGRST116 to 404', () => {
        const err = Object.assign(new Error('No rows'), { code: 'PGRST116' });
        const res = createMockRes();
        errorHandler(err, {}, res, () => {});
        assert.equal(res.statusCode, 404);
    });

    it('hides internal 500 messages outside development mode', () => {
        const prevEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            const origConsoleError = console.error;
            console.error = () => {};
            const res = createMockRes();
            errorHandler(new Error('secret db string'), {}, res, () => {});
            console.error = origConsoleError;
            assert.equal(res.statusCode, 500);
            assert.equal(res.body.message, 'Something went wrong on the server');
            assert.equal(res.body.details, undefined);
        } finally {
            process.env.NODE_ENV = prevEnv;
        }
    });
});

describe('verifyRazorpaySignature', () => {
    it('accepts valid HMAC-SHA256 signature and rejects tampered or malformed inputs', () => {
        const secret = 'test_secret_123';
        const orderId = 'order_ABC123';
        const paymentId = 'pay_XYZ789';
        const validSig = crypto
            .createHmac('sha256', secret)
            .update(`${orderId}|${paymentId}`)
            .digest('hex');

        assert.equal(_verifyRazorpaySignature(orderId, paymentId, validSig, secret), true);
        assert.equal(_verifyRazorpaySignature(orderId, paymentId, validSig.slice(0, -1) + (validSig.endsWith('0') ? '1' : '0'), secret), false);
        assert.equal(_verifyRazorpaySignature(orderId, paymentId, 'short', secret), false);
        assert.equal(_verifyRazorpaySignature(undefined, paymentId, validSig, secret), false);
        assert.equal(_verifyRazorpaySignature(orderId, paymentId, validSig, ''), false);
    });
});

describe('authMiddleware', () => {
    const origGetUser = supabase.auth.getUser;
    const origFrom = supabase.from;

    beforeEach(() => {
        supabase.auth.getUser = origGetUser;
        supabase.from = origFrom;
    });

    it('ignores forged user_metadata.role and user_metadata.organization_id', async () => {
        supabase.auth.getUser = async () => ({
            data: {
                user: {
                    id: 'user-1',
                    user_metadata: { role: 'superadmin', organization_id: 'forged-org' }
                }
            },
            error: null
        });

        supabase.from = (table) => {
            if (table === 'profiles') {
                return {
                    select: () => ({
                        eq: () => ({
                            maybeSingle: async () => ({ data: { organization_id: 'real-org' }, error: null })
                        })
                    })
                };
            }
            if (table === 'user_roles') {
                return {
                    select: () => ({
                        eq: async () => ({ data: [{ role: 'labour' }], error: null })
                    })
                };
            }
            throw new Error(`Unexpected table: ${table}`);
        };

        const req = { headers: { authorization: 'Bearer tok', 'x-organization-id': 'victim-org' }, query: {} };
        const res = createMockRes();
        let nextCalled = false;

        await protect(req, res, () => { nextCalled = true; });

        assert.equal(nextCalled, true);
        assert.equal(req.orgId, 'real-org');
        assert.equal(req.userRole, 'labour');
        assert.equal(req.isSuperAdmin, false);

        // authorize(['supervisor']) must reject even though user_metadata claims superadmin
        const authRes = createMockRes();
        let authNextCalled = false;
        await authorize(['supervisor'])(req, authRes, () => { authNextCalled = true; });
        assert.equal(authNextCalled, false);
        assert.equal(authRes.statusCode, 403);
    });

    it('rejects non-superadmin users with no organization instead of falling back to oldest org', async () => {
        supabase.auth.getUser = async () => ({
            data: { user: { id: 'user-2', user_metadata: { organization_id: 'forged-org' } } },
            error: null
        });

        supabase.from = (table) => {
            if (table === 'profiles') {
                return {
                    select: () => ({
                        eq: () => ({
                            maybeSingle: async () => ({ data: { organization_id: null }, error: null })
                        })
                    })
                };
            }
            if (table === 'user_roles') {
                return {
                    select: () => ({
                        eq: async () => ({ data: [{ role: 'supervisor' }], error: null })
                    })
                };
            }
            throw new Error(`Should never query ${table} as fallback`);
        };

        const req = { headers: { authorization: 'Bearer tok' }, query: {} };
        const res = createMockRes();
        let nextCalled = false;

        await protect(req, res, () => { nextCalled = true; });
        assert.equal(nextCalled, false);
        assert.equal(res.statusCode, 403);
    });

    it('allows DB-verified superadmin to scope organization via x-organization-id header', async () => {
        supabase.auth.getUser = async () => ({
            data: { user: { id: 'admin-1', user_metadata: {} } },
            error: null
        });

        supabase.from = (table) => {
            if (table === 'profiles') {
                return {
                    select: () => ({
                        eq: () => ({
                            maybeSingle: async () => ({ data: { organization_id: null }, error: null })
                        })
                    })
                };
            }
            if (table === 'user_roles') {
                return {
                    select: () => ({
                        eq: async () => ({ data: [{ role: 'superadmin' }], error: null })
                    })
                };
            }
            throw new Error(`Unexpected table: ${table}`);
        };

        const req = { headers: { authorization: 'Bearer tok', 'x-organization-id': 'org-42' }, query: {} };
        const res = createMockRes();
        let nextCalled = false;

        await protect(req, res, () => { nextCalled = true; });
        assert.equal(nextCalled, true);
        assert.equal(req.isSuperAdmin, true);
        assert.equal(req.orgId, 'org-42');
    });
});

describe('authRoutes register-supervisor', () => {
    const authRouter = require('../src/routes/authRoutes');
    const handler = authRouter.stack.find(layer => layer.route?.path === '/register-supervisor').route.stack.at(-1).handle;

    const origCreateUser = supabase.auth.admin.createUser;
    const origDeleteUser = supabase.auth.admin.deleteUser;
    const origFrom = supabase.from;

    beforeEach(() => {
        supabase.auth.admin.createUser = origCreateUser;
        supabase.auth.admin.deleteUser = origDeleteUser;
        supabase.from = origFrom;
    });

    it('rejects invalid signup payloads with 400', async () => {
        const res = createMockRes();
        await handler({ body: { email: 'not-an-email', password: '123', fullName: '' } }, res);
        assert.equal(res.statusCode, 400);
    });

    it('creates isolated org + profile + supervisor role and ignores forged body role/orgId', async () => {
        let roleWritten = null;
        let profileWritten = null;
        let metadataPassed = null;

        supabase.auth.admin.createUser = async (payload) => {
            metadataPassed = payload.user_metadata;
            return { data: { user: { id: 'new-user-1' } }, error: null };
        };
        supabase.from = (table) => {
            if (table === 'organizations') {
                return {
                    insert: () => ({
                        select: () => ({
                            single: async () => ({ data: { id: 'new-org-1' }, error: null })
                        })
                    })
                };
            }
            if (table === 'profiles') {
                return {
                    upsert: async (row) => {
                        profileWritten = row;
                        return { error: null };
                    }
                };
            }
            if (table === 'user_roles') {
                return {
                    upsert: async (row) => {
                        roleWritten = row;
                        return { error: null };
                    },
                    delete: () => ({
                        eq: () => ({
                            neq: async () => ({ error: null })
                        })
                    })
                };
            }
            throw new Error(`Unexpected table: ${table}`);
        };

        const res = createMockRes();
        await handler({
            body: {
                email: 'boss@example.com',
                password: 'password123',
                fullName: 'Ravi Kumar',
                phone: '9876543210',
                role: 'superadmin',
                organization_id: 'victim-org'
            }
        }, res);

        assert.equal(res.statusCode, 201);
        assert.equal(res.body.organizationId, 'new-org-1');
        assert.equal(roleWritten.role, 'supervisor');
        assert.equal(profileWritten.organization_id, 'new-org-1');
        assert.equal(metadataPassed.role, undefined);
        assert.equal(metadataPassed.organization_id, undefined);
    });

    it('rolls back org and auth user when role assignment fails', async () => {
        const deleted = { orgId: null, userId: null };

        supabase.auth.admin.createUser = async () => ({ data: { user: { id: 'new-user-2' } }, error: null });
        supabase.auth.admin.deleteUser = async (id) => {
            deleted.userId = id;
            return { error: null };
        };
        supabase.from = (table) => {
            if (table === 'organizations') {
                return {
                    insert: () => ({
                        select: () => ({
                            single: async () => ({ data: { id: 'new-org-2' }, error: null })
                        })
                    }),
                    delete: () => ({
                        eq: async (col, val) => {
                            if (col === 'id') deleted.orgId = val;
                            return { error: null };
                        }
                    })
                };
            }
            if (table === 'profiles') {
                return { upsert: async () => ({ error: null }) };
            }
            if (table === 'user_roles') {
                return { upsert: async () => ({ error: new Error('db failure') }) };
            }
            throw new Error(`Unexpected table: ${table}`);
        };

        const origConsoleError = console.error;
        console.error = () => {};
        const res = createMockRes();
        await handler({
            body: { email: 'fail@example.com', password: 'password123', fullName: 'Fail User' }
        }, res);
        console.error = origConsoleError;

        assert.equal(res.statusCode, 500);
        assert.deepEqual(deleted, { orgId: 'new-org-2', userId: 'new-user-2' });
    });
});

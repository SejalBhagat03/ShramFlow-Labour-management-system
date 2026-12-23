const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://unit-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'unit-test-service-role-key';

const {
    toPaise,
    fromPaise,
    calculateAmount,
    parseIdempotencyKey,
    extractExpectedUpdatedAt
} = require('../src/utils/helpers');

const supabasePath = require.resolve('../src/config/supabase');
const loggerPath = require.resolve('../src/utils/logger');
const workControllerPath = require.resolve('../src/controllers/workController');
const paymentControllerPath = require.resolve('../src/controllers/paymentController');

const { errorHandler } = require('../src/middlewares/errorMiddleware');

function makeNext(req, res) {
    return (err) => {
        if (err) {
            errorHandler(err, req, res, () => {});
        }
    };
}

function createRes() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        set(k, v) {
            this.headers[k.toLowerCase()] = v;
            return this;
        },
        setHeader(k, v) {
            this.headers[k.toLowerCase()] = v;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}

function createQueryChain(resolver) {
    const state = {
        op: 'select',
        payload: null,
        filters: {},
        inFilters: {},
        isNullFilters: [],
        limitVal: null
    };
    const chain = {
        select() { return chain; },
        insert(p) { state.op = 'insert'; state.payload = p; return chain; },
        update(p) { state.op = 'update'; state.payload = p; return chain; },
        eq(col, val) { state.filters[col] = val; return chain; },
        neq(col, val) { state.filters[`!${col}`] = val; return chain; },
        in(col, vals) { state.inFilters[col] = vals; return chain; },
        is(col, val) { if (val === null) state.isNullFilters.push(col); return chain; },
        order() { return chain; },
        limit(n) { state.limitVal = n; return chain; },
        async maybeSingle() { return resolver({ ...state, single: false }); },
        async single() { return resolver({ ...state, single: true }); },
        then(resolve, reject) {
            Promise.resolve(resolver({ ...state, single: false })).then(resolve, reject);
        }
    };
    return chain;
}

function loadFreshWithMocks(modulePath, mockSupabase, mockLogAudit) {
    delete require.cache[modulePath];
    require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: mockSupabase };
    require.cache[loggerPath] = { id: loggerPath, filename: loggerPath, loaded: true, exports: { logAudit: mockLogAudit } };
    return require(modulePath);
}

describe('Phase 2A helpers: integer paise, idempotency key & If-Match', () => {
    it('prevents IEEE-754 floating-point drift using integer paise', () => {
        const sumPaise = toPaise(0.1) + toPaise(0.2);
        assert.equal(sumPaise, 30);
        assert.equal(fromPaise(sumPaise), 0.3);
        assert.equal(calculateAmount(3.33, 100.5), 334.67);
        assert.equal(calculateAmount(10, 0), 0);
        assert.equal(calculateAmount(-1, 50), null);
        assert.equal(calculateAmount(5, NaN), null);
        assert.equal(toPaise(true), null);
    });

    it('validates idempotency keys strictly', () => {
        assert.deepEqual(parseIdempotencyKey('offline-abc_123:0'), { key: 'offline-abc_123:0', error: null });
        assert.equal(parseIdempotencyKey('').key, null);
        assert.equal(parseIdempotencyKey('a'.repeat(129)).error !== null, true);
        assert.equal(parseIdempotencyKey('bad key with spaces').error !== null, true);
        assert.equal(parseIdempotencyKey(123).error !== null, true);
    });

    it('parses If-Match and expected_updated_at timestamps', () => {
        const ts = '2026-12-23T08:00:00.000Z';
        assert.deepEqual(
            extractExpectedUpdatedAt({ headers: { 'if-match': `W/"${ts}"` }, body: {} }),
            { expectedUpdatedAt: ts, error: null }
        );
        assert.deepEqual(
            extractExpectedUpdatedAt({ headers: {}, body: { expected_updated_at: ts } }),
            { expectedUpdatedAt: ts, error: null }
        );
        assert.equal(
            extractExpectedUpdatedAt({ headers: { 'if-match': 'not-a-date' }, body: {} }).error !== null,
            true
        );
    });
});

describe('Phase 2A workController: idempotency, ownership, paise math & conflicts', () => {
    const ORG_A = 'org-a';
    const ORG_B = 'org-b';
    const SUP_USER = 'sup-user-1';
    const LAB_USER = 'lab-user-1';

    let db;
    let audits;
    let rpcCalls;
    let controller;

    beforeEach(() => {
        db = {
            labourers: [
                { id: 'lab-a', user_id: LAB_USER, organization_id: ORG_A, rate_per_meter: 120.5, is_deleted: false },
                { id: 'lab-b', user_id: 'other-user', organization_id: ORG_B, rate_per_meter: 90, is_deleted: false }
            ],
            projects: [
                { id: 'proj-a', organization_id: ORG_A, default_rate: 150, total_work_target: 1000, total_work_done: 10, is_deleted: false },
                { id: 'proj-b', organization_id: ORG_B, default_rate: 200, is_deleted: false }
            ],
            work_entries: [],
            edit_history: [],
            simulateInsertRaceKey: null,
            simulateUpdateZeroRows: false
        };
        audits = [];
        rpcCalls = [];

        const mockSupabase = {
            from(table) {
                return createQueryChain((state) => {
                    if (table === 'labourers') {
                        if (state.inFilters.id) {
                            const rows = db.labourers.filter(l =>
                                state.inFilters.id.includes(l.id) &&
                                (!state.filters.organization_id || l.organization_id === state.filters.organization_id) &&
                                (state.filters.is_deleted === undefined || l.is_deleted === state.filters.is_deleted)
                            );
                            return { data: rows, error: null };
                        }
                        const row = db.labourers.find(l =>
                            (!state.filters.id || l.id === state.filters.id) &&
                            (!state.filters.user_id || l.user_id === state.filters.user_id) &&
                            (!state.filters.organization_id || l.organization_id === state.filters.organization_id) &&
                            (state.filters.is_deleted === undefined || l.is_deleted === state.filters.is_deleted)
                        ) || null;
                        return { data: row, error: null };
                    }

                    if (table === 'projects') {
                        if (state.inFilters.id) {
                            const rows = db.projects.filter(p =>
                                state.inFilters.id.includes(p.id) &&
                                (!state.filters.organization_id || p.organization_id === state.filters.organization_id)
                            );
                            return { data: rows, error: null };
                        }
                        const row = db.projects.find(p =>
                            (!state.filters.id || p.id === state.filters.id) &&
                            (!state.filters.organization_id || p.organization_id === state.filters.organization_id)
                        ) || null;
                        return { data: row, error: null };
                    }

                    if (table === 'work_entries') {
                        if (state.op === 'select') {
                            if (state.inFilters.idempotency_key) {
                                const rows = db.work_entries.filter(w =>
                                    w.organization_id === state.filters.organization_id &&
                                    state.inFilters.idempotency_key.includes(w.idempotency_key)
                                );
                                return { data: rows, error: null };
                            }
                            if (state.filters.idempotency_key) {
                                const row = db.work_entries.find(w =>
                                    w.organization_id === state.filters.organization_id &&
                                    w.idempotency_key === state.filters.idempotency_key
                                ) || null;
                                return { data: row, error: null };
                            }
                            if (state.filters.id) {
                                const row = db.work_entries.find(w =>
                                    w.id === state.filters.id &&
                                    w.organization_id === state.filters.organization_id &&
                                    (state.filters.is_deleted === undefined || w.is_deleted === state.filters.is_deleted)
                                ) || null;
                                return { data: row, error: null };
                            }
                            return { data: [], error: null };
                        }

                        if (state.op === 'insert') {
                            const items = Array.isArray(state.payload) ? state.payload : [state.payload];
                            for (const item of items) {
                                if (db.simulateInsertRaceKey && item.idempotency_key === db.simulateInsertRaceKey) {
                                    db.simulateInsertRaceKey = null;
                                    db.work_entries.push({
                                        id: 'we-race-winner',
                                        ...item,
                                        updated_at: '2026-12-23T08:00:00.000Z'
                                    });
                                    return { data: null, error: { code: '23505', message: 'duplicate key value' } };
                                }
                                if (item.idempotency_key && db.work_entries.some(w =>
                                    w.organization_id === item.organization_id && w.idempotency_key === item.idempotency_key
                                )) {
                                    return { data: null, error: { code: '23505', message: 'duplicate key value' } };
                                }
                            }
                            const created = items.map((item, idx) => {
                                const row = {
                                    id: `we-${db.work_entries.length + idx + 1}`,
                                    is_deleted: false,
                                    payment_id: null,
                                    updated_at: '2026-12-23T08:00:00.000Z',
                                    ...item
                                };
                                db.work_entries.push(row);
                                return row;
                            });
                            return { data: Array.isArray(state.payload) ? created : created[0], error: null };
                        }

                        if (state.op === 'update') {
                            if (db.simulateUpdateZeroRows) {
                                return { data: null, error: null };
                            }
                            const idx = db.work_entries.findIndex(w =>
                                w.id === state.filters.id &&
                                w.organization_id === state.filters.organization_id &&
                                (state.filters.updated_at === undefined || w.updated_at === state.filters.updated_at) &&
                                (!state.isNullFilters.includes('payment_id') || w.payment_id === null)
                            );
                            if (idx === -1) return { data: null, error: null };
                            db.work_entries[idx] = {
                                ...db.work_entries[idx],
                                ...state.payload,
                                updated_at: '2026-12-23T08:05:00.000Z'
                            };
                            return { data: db.work_entries[idx], error: null };
                        }
                    }

                    if (table === 'edit_history' && state.op === 'insert') {
                        db.edit_history.push(state.payload);
                        return { data: state.payload, error: null };
                    }

                    return { data: null, error: null };
                });
            },
            async rpc(name, params) {
                rpcCalls.push({ name, params });
                return { data: null, error: null };
            }
        };

        controller = loadFreshWithMocks(workControllerPath, mockSupabase, async (entry) => {
            audits.push(entry);
        });
    });

    it('forces supervisor_id from req.user.id and calculates amount in integer paise', async () => {
        const req = {
            orgId: ORG_A,
            user: { id: SUP_USER },
            userRoles: ['supervisor'],
            headers: { 'idempotency-key': 'offline-work-1' },
            body: {
                labourer_id: 'lab-a',
                project_id: 'proj-a',
                supervisor_id: 'forged-supervisor-id',
                date: '2026-12-23',
                meters: 3.33,
                rate_applied: 100.5
            }
        };
        const res = createRes();
        await controller.createWorkEntry(req, res, makeNext(req, res));

        assert.equal(res.statusCode, 201);
        assert.equal(res.body.supervisor_id, SUP_USER);
        assert.equal(res.body.amount, 334.67);
        assert.equal(res.body.wage_amount, 334.67);
        assert.equal(res.body.idempotency_key, 'offline-work-1');
        assert.equal(db.work_entries.length, 1);
        assert.equal(audits.length, 1);
    });

    it('replays duplicate Idempotency-Key without creating duplicate rows or audits', async () => {
        const req = {
            orgId: ORG_A,
            user: { id: SUP_USER },
            userRoles: ['supervisor'],
            headers: { 'idempotency-key': 'offline-dup-1' },
            body: {
                labourer_id: 'lab-a',
                date: '2026-12-23',
                work_done: 5
            }
        };
        const res1 = createRes();
        const res2 = createRes();
        await controller.createWorkEntry(req, res1, makeNext(req, res1));
        await controller.createWorkEntry(req, res2, makeNext(req, res2));

        assert.equal(res1.statusCode, 201);
        assert.equal(res2.statusCode, 200);
        assert.equal(res2.headers['x-idempotent-replay'], 'true');
        assert.equal(res2.body.id, res1.body.id);
        assert.equal(db.work_entries.length, 1);
        assert.equal(audits.length, 1);
    });

    it('recovers cleanly from concurrent 23505 unique constraint violation', async () => {
        db.simulateInsertRaceKey = 'offline-race-1';
        const req = {
            orgId: ORG_A,
            user: { id: SUP_USER },
            userRoles: ['supervisor'],
            headers: { 'idempotency-key': 'offline-race-1' },
            body: {
                labourer_id: 'lab-a',
                date: '2026-12-23',
                work_done: 4
            }
        };
        const res = createRes();
        await controller.createWorkEntry(req, res, makeNext(req, res));

        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['x-idempotent-replay'], 'true');
        assert.equal(res.body.id, 'we-race-winner');
        assert.equal(db.work_entries.length, 1);
        assert.equal(audits.length, 0);
    });

    it('ignores labourer-submitted amount and rate_applied and forces submitted status', async () => {
        const req = {
            orgId: ORG_A,
            user: { id: LAB_USER },
            userRoles: ['labour'],
            headers: {},
            body: {
                labourer_id: 'lab-b', // cross-org attempt ignored; bound to own record
                date: '2026-12-23',
                meters: 2,
                rate_applied: 99999,
                amount: 999999
            }
        };
        const res = createRes();
        await controller.createWorkEntry(req, res, makeNext(req, res));

        assert.equal(res.statusCode, 201);
        assert.equal(res.body.labourer_id, 'lab-a');
        assert.equal(res.body.supervisor_id, LAB_USER);
        assert.equal(res.body.status, 'submitted');
        assert.equal(res.body.amount, 241); // 2 * 120.5 labourer rate
    });

    it('allows supervisor lump-sum positive amount override and logs audit trail', async () => {
        const req = {
            orgId: ORG_A,
            user: { id: SUP_USER },
            userRoles: ['supervisor'],
            headers: {},
            body: {
                labourer_id: 'lab-a',
                project_id: 'proj-a',
                date: '2026-12-23',
                meters: 2,
                amount: 500.25
            }
        };
        const res = createRes();
        await controller.createWorkEntry(req, res, makeNext(req, res));

        assert.equal(res.statusCode, 201);
        assert.equal(res.body.amount, 500.25);
        assert.equal(audits.length, 1);
        assert.equal(audits[0].action, 'CREATE_WITH_AMOUNT_OVERRIDE');
        assert.equal(audits[0].newValue.amount_override, true);
        assert.equal(audits[0].newValue.computed_amount, 300); // 2 * 150 project default_rate
        assert.equal(audits[0].newValue.override_amount, 500.25);
    });

    it('rejects cross-organization labourer_id and project_id', async () => {
        const reqLab = {
            orgId: ORG_A,
            user: { id: SUP_USER },
            userRoles: ['supervisor'],
            headers: {},
            body: { labourer_id: 'lab-b', date: '2026-12-23', meters: 3 }
        };
        const resLab = createRes();
        await controller.createWorkEntry(reqLab, resLab, makeNext(reqLab, resLab));
        assert.equal(resLab.statusCode, 404);

        const reqProj = {
            orgId: ORG_A,
            user: { id: SUP_USER },
            userRoles: ['supervisor'],
            headers: {},
            body: { labourer_id: 'lab-a', project_id: 'proj-b', date: '2026-12-23', meters: 3 }
        };
        const resProj = createRes();
        await controller.createWorkEntry(reqProj, resProj, makeNext(reqProj, resProj));
        assert.equal(resProj.statusCode, 404);
        assert.equal(db.work_entries.length, 0);
    });

    it('deduplicates bulk requests with stable per-row keys on partial and full retries', async () => {
        db.work_entries.push({
            id: 'we-existing-0',
            organization_id: ORG_A,
            labourer_id: 'lab-a',
            project_id: 'proj-a',
            idempotency_key: 'batch-1:0',
            amount: 300,
            is_deleted: false
        });

        const req = {
            orgId: ORG_A,
            user: { id: SUP_USER },
            userRoles: ['supervisor'],
            headers: { 'idempotency-key': 'batch-1' },
            body: {
                entries: [
                    { labourer_id: 'lab-a', project_id: 'proj-a', date: '2026-12-23', meters: 2 },
                    { labourer_id: 'lab-a', project_id: 'proj-a', date: '2026-12-23', meters: 3, supervisor_id: 'evil-id' }
                ]
            }
        };

        const res1 = createRes();
        await controller.bulkCreateWorkEntries(req, res1, makeNext(req, res1));
        assert.equal(res1.statusCode, 201);
        assert.equal(res1.body.length, 2);
        assert.equal(res1.body[0].id, 'we-existing-0');
        assert.equal(res1.body[1].idempotency_key, 'batch-1:1');
        assert.equal(res1.body[1].supervisor_id, SUP_USER);
        assert.equal(res1.body[1].amount, 450);
        assert.equal(db.work_entries.length, 2);

        const res2 = createRes();
        await controller.bulkCreateWorkEntries(req, res2, makeNext(req, res2));
        assert.equal(res2.statusCode, 200);
        assert.equal(res2.headers['x-idempotent-replay'], 'true');
        assert.equal(db.work_entries.length, 2);
    });

    it('recalculates amount on updateWorkEntry and rejects stale If-Match with 409', async () => {
        db.work_entries.push({
            id: 'we-upd-1',
            organization_id: ORG_A,
            labourer_id: 'lab-a',
            project_id: 'proj-a',
            meters: 2,
            work_done: 2,
            rate_applied: 150,
            amount: 300,
            status: 'pending',
            payment_id: null,
            is_deleted: false,
            updated_at: '2026-12-23T08:00:00.000Z'
        });

        const staleReq = {
            params: { id: 'we-upd-1' },
            orgId: ORG_A,
            user: { id: SUP_USER },
            headers: { 'if-match': '2026-12-23T07:00:00.000Z' },
            body: { meters: 5 }
        };
        const staleRes = createRes();
        await controller.updateWorkEntry(staleReq, staleRes, makeNext(staleReq, staleRes));
        assert.equal(staleRes.statusCode, 409);
        assert.equal(staleRes.body.code, 'CONFLICT');
        assert.equal(staleRes.body.serverRecord.id, 'we-upd-1');

        const freshReq = {
            params: { id: 'we-upd-1' },
            orgId: ORG_A,
            user: { id: SUP_USER },
            headers: { 'if-match': '2026-12-23T08:00:00.000Z' },
            body: { meters: 5 }
        };
        const freshRes = createRes();
        await controller.updateWorkEntry(freshReq, freshRes, makeNext(freshReq, freshRes));
        assert.equal(freshRes.statusCode, 200);
        assert.equal(freshRes.body.amount, 750);
        assert.equal(freshRes.body.wage_amount, 750);
    });

    it('rejects stale updateWorkStatus with 409 and rejects cross-org getSmartSplit', async () => {
        db.work_entries.push({
            id: 'we-stat-1',
            organization_id: ORG_A,
            status: 'pending',
            payment_id: null,
            is_deleted: false,
            updated_at: '2026-12-23T08:00:00.000Z'
        });

        const statRes = createRes();
        await controller.updateWorkStatus({
            params: { id: 'we-stat-1' },
            orgId: ORG_A,
            user: { id: SUP_USER },
            headers: { 'if-match': '2026-12-23T06:00:00.000Z' },
            body: { status: 'approved' }
        }, statRes, makeNext({}, statRes));
        assert.equal(statRes.statusCode, 409);
        assert.equal(statRes.body.code, 'CONFLICT');

        const splitRes = createRes();
        await controller.getSmartSplit({
            orgId: ORG_A,
            user: { id: SUP_USER },
            body: { labour_ids: ['lab-a', 'lab-b'], total_quantity: 10 }
        }, splitRes, makeNext({}, splitRes));
        assert.equal(splitRes.statusCode, 404);
    });
});

describe('Phase 2A paymentController: idempotency & atomic RPC settlement', () => {
    const ORG_A = 'org-a';
    const SUP_USER = 'sup-user-1';
    let payments;
    let audits;
    let rpcHandler;
    let paymentController;

    beforeEach(() => {
        payments = [];
        audits = [];
        rpcHandler = async () => ({
            data: {
                success: true,
                replayed: false,
                summary: { total_entries_processed: 2, labourers_settled: 1, labourers_flagged: 0, total_amount_settled: 450 },
                details: { settled: [{ labourerId: 'lab-a', amount: 450, payment_id: 'pay-1' }], flagged: [] }
            },
            error: null
        });

        const mockSupabase = {
            from(table) {
                return createQueryChain((state) => {
                    if (table === 'labourers') {
                        return { data: state.filters.id === 'lab-a' && state.filters.organization_id === ORG_A ? { id: 'lab-a' } : null, error: null };
                    }
                    if (table === 'projects') {
                        return { data: state.filters.id === 'proj-a' && state.filters.organization_id === ORG_A ? { id: 'proj-a', is_deleted: false } : null, error: null };
                    }
                    if (table === 'payments') {
                        if (state.op === 'select' && state.filters.idempotency_key) {
                            const row = payments.find(p => p.organization_id === state.filters.organization_id && p.idempotency_key === state.filters.idempotency_key) || null;
                            return { data: row, error: null };
                        }
                        if (state.op === 'insert') {
                            const row = { id: `pay-${payments.length + 1}`, ...state.payload };
                            payments.push(row);
                            return { data: row, error: null };
                        }
                    }
                    if (table === 'activities') {
                        return { data: state.payload, error: null };
                    }
                    return { data: null, error: null };
                });
            },
            async rpc(name, params) {
                return rpcHandler(name, params);
            }
        };

        paymentController = loadFreshWithMocks(paymentControllerPath, mockSupabase, async (entry) => {
            audits.push(entry);
        });
    });

    it('replays duplicate manual payment and forces supervisor_id from req.user.id', async () => {
        const req = {
            orgId: ORG_A,
            user: { id: SUP_USER },
            headers: { 'idempotency-key': 'pay-idem-1' },
            body: { amount: 250.555, labourer_id: 'lab-a', method: 'cash', supervisor_id: 'forged-id' }
        };
        const res1 = createRes();
        const res2 = createRes();
        await paymentController.createManualPayment(req, res1, makeNext(req, res1));
        await paymentController.createManualPayment(req, res2, makeNext(req, res2));

        assert.equal(res1.statusCode, 201);
        assert.equal(res1.body.supervisor_id, SUP_USER);
        assert.equal(res1.body.amount, 250.56);
        assert.equal(res2.statusCode, 200);
        assert.equal(res2.headers['x-idempotent-replay'], 'true');
        assert.equal(payments.length, 1);
        assert.equal(audits.length, 1);
    });

    it('delegates autoSettlePayments to atomic RPC and propagates replay header', async () => {
        let captured = null;
        rpcHandler = async (name, params) => {
            captured = { name, params };
            return { data: { success: true, replayed: true, summary: { total_amount_settled: 450 } }, error: null };
        };

        const res = createRes();
        await paymentController.autoSettlePayments({
            orgId: ORG_A,
            user: { id: SUP_USER },
            headers: { 'idempotency-key': 'settle-key-1' },
            body: { project_id: 'proj-a', method: 'upi' }
        }, res, makeNext({}, res));

        assert.equal(captured.name, 'settle_work_entries_atomic');
        assert.equal(captured.params._supervisor_id, SUP_USER);
        assert.equal(captured.params._idempotency_key, 'settle-key-1');
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['x-idempotent-replay'], 'true');
    });

    it('fails closed (503) when atomic settlement RPC is missing and rejects cross-org project_id', async () => {
        const crossRes = createRes();
        await paymentController.autoSettlePayments({
            orgId: ORG_A,
            user: { id: SUP_USER },
            headers: {},
            body: { project_id: 'proj-other-org', method: 'cash' }
        }, crossRes, makeNext({}, crossRes));
        assert.equal(crossRes.statusCode, 404);

        rpcHandler = async () => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } });
        const missingRes = createRes();
        await paymentController.autoSettlePayments({
            orgId: ORG_A,
            user: { id: SUP_USER },
            headers: {},
            body: { global: true, method: 'cash' }
        }, missingRes, makeNext({}, missingRes));
        assert.equal(missingRes.statusCode, 503);
    });
});

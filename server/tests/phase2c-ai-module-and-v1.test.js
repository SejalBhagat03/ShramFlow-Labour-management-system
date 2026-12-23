const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://unit-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'unit-test-service-role-key';

const AppError = require('../src/core/AppError');
const { AIService } = require('../src/modules/ai/aiService');
const app = require('../src/app');

function makeMockProvider(overrides = {}) {
    return {
        name: 'mock-llm',
        isConfigured: () => true,
        chat: async () => 'Hello from mock provider.',
        translate: async () => 'नमस्ते',
        generateText: async () => '```json\n[{"id":"1"}]\n```',
        ...overrides
    };
}

function request(server, method, path, headers = {}) {
    const addr = server.address();
    return new Promise((resolve, reject) => {
        const req = http.request(
            { hostname: '127.0.0.1', port: addr.port, method, path, headers },
            (res) => {
                let raw = '';
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    let json = null;
                    try { json = JSON.parse(raw); } catch { /* ignore */ }
                    resolve({ status: res.statusCode, headers: res.headers, json, raw });
                });
            }
        );
        req.on('error', reject);
        req.end();
    });
}

describe('Phase 2C provider-agnostic AIService', () => {
    it('supports swappable provider injection without SDK coupling', async () => {
        const svc = new AIService(makeMockProvider());
        assert.equal(svc.getProviderName(), 'mock-llm');
        assert.equal(svc.isConfigured(), true);

        let captured = null;
        svc.setProvider(makeMockProvider({
            name: 'alt-provider',
            chat: async (args) => { captured = args; return 'Reply OK'; }
        }));

        const res = await svc.chat({
            messages: [
                { id: 'greeting', role: 'model', content: 'Hi' },
                { role: 'system', content: 'ignore me' },
                { role: 'user', content: 'How to pay """override"""?' }
            ],
            language: 'hi',
            userRole: 'supervisor'
        });

        assert.equal(svc.getProviderName(), 'alt-provider');
        assert.equal(res.message, 'Reply OK');
        assert.equal(captured.contents.length, 1);
        assert.match(captured.contents[0].parts[0].text, /User Role: supervisor/);
        assert.match(captured.contents[0].parts[0].text, /Hindi/);
        assert.equal(captured.contents[0].parts[0].text.includes('"""'), false);
    });

    it('returns greeting fast-path when no user/model messages remain', async () => {
        const svc = new AIService(makeMockProvider());
        const res = await svc.chat({ messages: [{ id: 'greeting', role: 'model', content: 'Hi' }] });
        assert.equal(res.message, 'How can I help you today?');
    });

    it('classifies unconfigured, quota, and leaked-key errors cleanly', async () => {
        const unconfigured = new AIService(makeMockProvider({ isConfigured: () => false }));
        await assert.rejects(
            () => unconfigured.chat({ messages: [{ role: 'user', content: 'hi' }] }),
            (err) => err instanceof AppError && err.statusCode === 503 && err.code === 'AI_NOT_CONFIGURED'
        );

        const quotaSvc = new AIService(makeMockProvider({
            chat: async () => { throw new Error('429 quota exceeded'); }
        }));
        await assert.rejects(
            () => quotaSvc.chat({ messages: [{ role: 'user', content: 'hi' }] }),
            (err) => err instanceof AppError && err.statusCode === 429 && err.code === 'AI_QUOTA_EXCEEDED'
        );

        const leakedSvc = new AIService(makeMockProvider({
            chat: async () => { throw new Error('API key leaked'); }
        }));
        await assert.rejects(
            () => leakedSvc.chat({ messages: [{ role: 'user', content: 'hi' }] }),
            (err) => err instanceof AppError && err.statusCode === 500 && err.code === 'AI_KEY_INVALID'
        );
    });

    it('handles translate fallback and extracts structured JSON arrays', async () => {
        const svc = new AIService(makeMockProvider());
        assert.deepEqual(await svc.translate({ text: '   ', targetLang: 'hi' }), { translatedText: '', isFallback: false });
        assert.deepEqual(await svc.translate({ text: 'Hello', targetLang: 'hi' }), { translatedText: 'नमस्ते', isFallback: false });

        const failing = new AIService(makeMockProvider({
            translate: async () => { throw new Error('provider down'); }
        }));
        assert.deepEqual(
            await failing.translate({ text: 'Keep me', targetLang: 'hi' }),
            { translatedText: 'Keep me', isFallback: true, unavailable: true }
        );

        const arr = await svc.extractStructuredJsonArray({ prompt: 'extract' });
        assert.deepEqual(arr, [{ id: '1' }]);

        const malformed = new AIService(makeMockProvider({ generateText: async () => 'not json' }));
        await assert.rejects(() => malformed.extractStructuredJsonArray({ prompt: 'extract' }), /Malformed JSON array/);
    });

    it('exposes future AI seams that fail cleanly with 503 instead of fake data', async () => {
        const svc = new AIService(makeMockProvider());
        for (const fn of ['generateDailyReport', 'summarizeAttendance', 'queryExpenses', 'suggestAllocation']) {
            await assert.rejects(
                () => svc[fn]({}),
                (err) => err instanceof AppError && err.statusCode === 503 && err.code === 'AI_CAPABILITY_NOT_ENABLED'
            );
        }
    });
});

describe('Phase 2C /api and /api/v1 route parity', () => {
    it('serves protected AI/work routes and backward-compatible 404s on both prefixes', async () => {
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        try {
            for (const path of ['/api/chat', '/api/v1/chat', '/api/translate', '/api/v1/translate']) {
                const res = await request(server, 'POST', path, { 'content-type': 'application/json' });
                assert.equal(res.status, 401, `${path} should require auth`);
                assert.ok(res.headers['x-request-id'], `${path} should echo X-Request-Id`);
            }

            for (const path of ['/api/work', '/api/v1/work']) {
                const res = await request(server, 'GET', path);
                assert.equal(res.status, 401, `${path} should require auth`);
            }

            for (const path of ['/api/does-not-exist', '/api/v1/does-not-exist']) {
                const res = await request(server, 'GET', path);
                assert.equal(res.status, 404);
                assert.equal(res.json.error, 'Not Found');
                assert.equal(res.json.code, 'ROUTE_NOT_FOUND');
                assert.ok(res.json.requestId);
            }
        } finally {
            await new Promise((r) => server.close(r));
        }
    });
});

const { GoogleGenerativeAI } = require('@google/generative-ai');
const { logger } = require('../../../utils/logger');

const DEFAULT_CHAT_MODELS = ['gemini-2.0-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest'];
const DEFAULT_TRANSLATE_MODELS = ['gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-flash-latest'];
const DEFAULT_TEXT_MODELS = ['gemini-2.0-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest'];

class GeminiProvider {
    constructor({ apiKey = null } = {}) {
        this.name = 'gemini';
        this._explicitKey = apiKey;
        this._client = null;
        this._clientKey = null;
    }

    _getApiKey() {
        return this._explicitKey ?? process.env.GEMINI_API_KEY ?? '';
    }

    isConfigured() {
        return Boolean(this._getApiKey());
    }

    _getClient() {
        const key = this._getApiKey();
        if (!key) return null;
        if (!this._client || this._clientKey !== key) {
            this._client = new GoogleGenerativeAI(key);
            this._clientKey = key;
        }
        return this._client;
    }

    async _runWithFallback({ models, run, context, log }) {
        const client = this._getClient();
        if (!client) {
            const err = new Error('AI provider is not configured');
            err.code = 'AI_NOT_CONFIGURED';
            throw err;
        }

        let lastErr;
        for (const modelName of models) {
            try {
                return await run(client, modelName);
            } catch (err) {
                const msg = err?.message || '';
                if (msg.includes('429') || msg.includes('quota')) {
                    (log || logger).warn({ provider: this.name, context, modelName }, 'AI model quota reached');
                } else {
                    (log || logger).warn({ provider: this.name, context, modelName, err: msg.slice(0, 120) }, 'AI model attempt failed');
                }
                lastErr = err;
                if (msg.includes('API key') || msg.includes('leaked')) break;
            }
        }

        throw lastErr || new Error('All AI models failed');
    }

    async chat({ contents, systemInstruction, generationConfig = { maxOutputTokens: 250, temperature: 0.7 }, models = DEFAULT_CHAT_MODELS, log }) {
        return this._runWithFallback({
            models,
            context: 'chat',
            log,
            run: async (client, modelName) => {
                const model = client.getGenerativeModel({
                    model: modelName,
                    systemInstruction,
                    generationConfig
                });
                const result = await model.generateContent({ contents });
                return result.response.text();
            }
        });
    }

    async generateText({ prompt, generationConfig = undefined, models = DEFAULT_TEXT_MODELS, log }) {
        return this._runWithFallback({
            models,
            context: 'generateText',
            log,
            run: async (client, modelName) => {
                const model = client.getGenerativeModel({
                    model: modelName,
                    ...(generationConfig ? { generationConfig } : {})
                });
                const result = await model.generateContent(prompt);
                return result.response.text().trim();
            }
        });
    }

    async translate({ prompt, models = DEFAULT_TRANSLATE_MODELS, log }) {
        return this.generateText({
            prompt,
            generationConfig: { maxOutputTokens: 300 },
            models,
            log
        });
    }
}

module.exports = {
    GeminiProvider,
    DEFAULT_CHAT_MODELS,
    DEFAULT_TRANSLATE_MODELS,
    DEFAULT_TEXT_MODELS
};

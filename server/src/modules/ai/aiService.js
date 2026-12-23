const AppError = require('../../core/AppError');
const { extractJsonArray, sanitizePromptText } = require('../../utils/helpers');
const { GeminiProvider } = require('./providers/geminiProvider');

/**
 * Provider-agnostic AI service for ShramFlow.
 * Defaults to GeminiProvider; callers/tests may swap providers via setProvider()
 * or constructor injection without coupling routes or business logic to any SDK.
 */
class AIService {
    constructor(provider = new GeminiProvider()) {
        this._provider = provider;
    }

    setProvider(provider) {
        this._provider = provider;
    }

    getProviderName() {
        return this._provider?.name || 'unknown';
    }

    isConfigured() {
        return Boolean(this._provider && this._provider.isConfigured());
    }

    _classifyError(error, fallbackMessage) {
        const msg = error?.message || '';
        if (error?.code === 'AI_NOT_CONFIGURED') {
            return AppError.serviceUnavailable('AI service is not configured', 'AI_NOT_CONFIGURED');
        }
        if (msg.includes('quota') || msg.includes('429')) {
            return AppError.tooManyRequests('System is busy right now (Quota Reached). Please try again shortly.', 'AI_QUOTA_EXCEEDED');
        }
        if (msg.includes('leaked')) {
            return new AppError('API Key rejected as leaked. Please rotate GEMINI_API_KEY.', 500, 'AI_KEY_INVALID');
        }
        if (msg.includes('API key not found')) {
            return new AppError('Invalid API Key configuration.', 500, 'AI_KEY_INVALID');
        }
        return new AppError(fallbackMessage, 500, 'AI_ERROR');
    }

    async chat({ messages, language = 'en', userRole = 'labour', log }) {
        if (!this.isConfigured()) {
            throw AppError.serviceUnavailable('AI service is not configured', 'AI_NOT_CONFIGURED');
        }

        const contents = (Array.isArray(messages) ? messages : [])
            .slice(-20)
            .filter(m => m && m.id !== 'greeting' && m.role !== 'system' && typeof m.content === 'string')
            .map(m => ({
                role: m.role === 'user' ? 'user' : 'model',
                parts: [{ text: sanitizePromptText(m.content, 2000) }]
            }));

        if (contents.length === 0) {
            return { message: 'How can I help you today?' };
        }

        const verifiedRole = userRole || 'labour';
        if (contents[contents.length - 1].role === 'user') {
            contents[contents.length - 1].parts[0].text += `\n\n(Context: User Role: ${verifiedRole}, Preferred Language: ${language === 'hi' ? 'Hindi' : 'English'})`;
        }

        const systemInstruction = `ShramFlow Assistant.
Reply in 2 sentences max.
CRITICAL: Reply in ${language === 'hi' ? 'Hindi' : 'English'} ONLY.
Help with: Adding Labour, Work, Payments, Fraud.`;

        try {
            const reply = await this._provider.chat({
                contents,
                systemInstruction,
                generationConfig: { maxOutputTokens: 250, temperature: 0.7 },
                log
            });
            return { message: reply };
        } catch (err) {
            throw this._classifyError(err, 'AI Communication Failure');
        }
    }

    async translate({ text, targetLang = 'en', log }) {
        if (typeof text !== 'string' || !text.trim()) {
            return { translatedText: '', isFallback: false };
        }

        if (!this.isConfigured()) {
            throw AppError.serviceUnavailable('Translation service is not configured', 'AI_NOT_CONFIGURED');
        }

        const safeText = sanitizePromptText(text, 5000);
        const prompt = `Translate the text inside triple quotes to ${targetLang === 'hi' ? 'Hindi' : 'English'}. Return ONLY the translated raw text with no intro, markdown, or quotes.\n\n"""\n${safeText}\n"""`;

        try {
            const translatedText = await this._provider.translate({ prompt, log });
            return { translatedText, isFallback: false };
        } catch {
            return {
                translatedText: text,
                isFallback: true,
                unavailable: true
            };
        }
    }

    async generateText({ prompt, generationConfig, models, log }) {
        if (!this.isConfigured()) {
            throw AppError.serviceUnavailable('AI service is not configured', 'AI_NOT_CONFIGURED');
        }
        return this._provider.generateText({ prompt, generationConfig, models, log });
    }

    async extractStructuredJsonArray({ prompt, models, log }) {
        const text = await this.generateText({ prompt, models, log });
        const parsed = extractJsonArray(text);
        if (!parsed) {
            throw new Error('Malformed JSON array from AI parser');
        }
        return parsed;
    }

    // Documented future extension seams (no fake outputs or dead routes exposed)
    async generateDailyReport() {
        throw AppError.serviceUnavailable('Daily AI report generation is not enabled yet', 'AI_CAPABILITY_NOT_ENABLED');
    }

    async summarizeAttendance() {
        throw AppError.serviceUnavailable('AI attendance summarization is not enabled yet', 'AI_CAPABILITY_NOT_ENABLED');
    }

    async queryExpenses() {
        throw AppError.serviceUnavailable('Natural-language expense query is not enabled yet', 'AI_CAPABILITY_NOT_ENABLED');
    }

    async suggestAllocation() {
        throw AppError.serviceUnavailable('AI labour allocation suggestions are not enabled yet', 'AI_CAPABILITY_NOT_ENABLED');
    }
}

const aiService = new AIService();

module.exports = { AIService, aiService };

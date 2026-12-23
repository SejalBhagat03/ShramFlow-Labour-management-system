const express = require('express');
const cors = require('cors');
require('dotenv').config();
const { GoogleGenerativeAI } = require('@google/generative-ai');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const supabase = require('./config/supabase');
const { errorHandler } = require('./middlewares/errorMiddleware');
const { protect } = require('./middlewares/authMiddleware');
const { sanitizePromptText } = require('./utils/helpers');

const app = express();

// Security Middlewares
app.use(helmet());

const allowedOrigins = (process.env.FRONTEND_URL || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true); // Allow non-browser clients (curl, health probes)
        if (allowedOrigins.includes(origin)) return callback(null, true);
        if (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
            return callback(null, true);
        }
        return callback(new Error('Origin not allowed by CORS policy'));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-organization-id', 'Idempotency-Key', 'If-Match', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'X-Idempotent-Replay']
}));

// Keep default body limit tight; OCR base64 endpoint opts into a larger cap below
app.use('/api/ocr/parse-diary', express.json({ limit: '15mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ limit: '2mb', extended: true }));

// Rate Limiting
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    message: { error: 'Too many requests from this IP, please try again later' },
    standardHeaders: true,
    legacyHeaders: false,
});

const aiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 50,
    message: { error: 'Too many AI/OCR requests from this IP, please try again after 15 minutes' },
    standardHeaders: true,
    legacyHeaders: false,
});

app.use('/api', apiLimiter);

// Routes
const authRoutes = require('./routes/authRoutes');
const labourRoutes = require('./routes/labourRoutes');
const workRoutes = require('./routes/workRoutes');
const historyRoutes = require('./routes/historyRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const auditRoutes = require('./routes/auditRoutes');
const projectRoutes = require('./routes/projectRoutes');
const trashRoutes = require('./routes/trashRoutes');
const commandCenterRoutes = require('./routes/commandCenterRoutes');
const userRoutes = require('./routes/userRoutes');
const ocrRoutes = require('./routes/ocrRoutes');
const reconciliationRoutes = require('./routes/reconciliationRoutes');

// Lazy Gemini client
let cachedGenAI = null;
function getGenAI() {
    if (!process.env.GEMINI_API_KEY) return null;
    if (!cachedGenAI) {
        cachedGenAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    }
    return cachedGenAI;
}

// Health Route (verifies DB reachability without exposing secret-key presence flags)
app.get('/api/health', async (req, res) => {
    try {
        const { error } = await supabase.from('organizations').select('id').limit(1);
        if (error) {
            return res.status(503).json({ status: 'DEGRADED', db: 'unreachable' });
        }
        res.json({ status: 'OK', db: 'connected', version: '1.1.0-stable' });
    } catch {
        res.status(503).json({ status: 'DEGRADED', db: 'unreachable' });
    }
});

// Chat AI Route
app.post('/api/chat', aiLimiter, protect, async (req, res) => {
    try {
        const { messages, language } = req.body;
        const genAI = getGenAI();

        if (!genAI) {
            return res.status(503).json({ error: 'AI service is not configured' });
        }

        if (!Array.isArray(messages)) {
            return res.status(400).json({ error: 'messages must be an array' });
        }

        const contents = messages
            .slice(-20)
            .filter(m => m && m.id !== 'greeting' && m.role !== 'system' && typeof m.content === 'string')
            .map(m => ({
                role: m.role === 'user' ? 'user' : 'model',
                parts: [{ text: sanitizePromptText(m.content, 2000) }]
            }));

        if (contents.length === 0) {
            return res.json({ message: 'How can I help you today?' });
        }

        // Use verified DB role from authMiddleware instead of client-supplied userRole
        const verifiedRole = req.userRole || 'labour';
        if (contents[contents.length - 1].role === 'user') {
            contents[contents.length - 1].parts[0].text += `\n\n(Context: User Role: ${verifiedRole}, Preferred Language: ${language === 'hi' ? 'Hindi' : 'English'})`;
        }

        const dynamicInstructions = `ShramFlow Assistant.
Reply in 2 sentences max.
CRITICAL: Reply in ${language === 'hi' ? 'Hindi' : 'English'} ONLY.
Help with: Adding Labour, Work, Payments, Fraud.`;

        const models = ['gemini-2.0-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest'];
        let lastErr;

        for (const modelName of models) {
            try {
                const model = genAI.getGenerativeModel({
                    model: modelName,
                    systemInstruction: dynamicInstructions,
                    generationConfig: { maxOutputTokens: 250, temperature: 0.7 }
                });

                const result = await model.generateContent({ contents });
                return res.json({ message: result.response.text() });
            } catch (err) {
                const msg = err?.message || '';
                if (msg.includes('429') || msg.includes('quota')) {
                    console.warn(`[Chat AI] Quota reached for ${modelName}`);
                } else {
                    console.warn(`[Chat AI] ${modelName} failed:`, msg.slice(0, 120));
                }
                lastErr = err;
                if (msg.includes('API key') || msg.includes('leaked')) break;
            }
        }

        const lastMsg = lastErr?.message || '';
        if (lastMsg.includes('quota') || lastMsg.includes('429')) {
            return res.status(429).json({
                error: 'System is busy right now (Quota Reached). Please try again shortly.'
            });
        }

        throw lastErr || new Error('AI request failed');
    } catch (error) {
        const msg = error?.message || '';
        console.error('[Chat AI Error]:', msg);

        let userMessage = 'AI Communication Failure';
        if (msg.includes('leaked')) {
            userMessage = 'API Key rejected as leaked. Please rotate GEMINI_API_KEY.';
        } else if (msg.includes('API key not found')) {
            userMessage = 'Invalid API Key configuration.';
        }

        res.status(500).json({ error: userMessage });
    }
});

app.post('/api/translate', aiLimiter, protect, async (req, res) => {
    try {
        const { text, targetLang } = req.body;
        if (typeof text !== 'string' || !text.trim()) {
            return res.json({ translatedText: '' });
        }
        if (text.length > 5000) {
            return res.status(400).json({ error: 'Text exceeds maximum allowed length (5000 characters)' });
        }

        const genAI = getGenAI();
        if (!genAI) {
            return res.status(503).json({ error: 'Translation service is not configured' });
        }

        const safeText = sanitizePromptText(text, 5000);
        const models = ['gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-flash-latest'];
        let translatedText = null;

        for (const modelName of models) {
            try {
                const model = genAI.getGenerativeModel({
                    model: modelName,
                    generationConfig: { maxOutputTokens: 300 }
                });
                const prompt = `Translate the text inside triple quotes to ${targetLang === 'hi' ? 'Hindi' : 'English'}. Return ONLY the translated raw text with no intro, markdown, or quotes.\n\n"""\n${safeText}\n"""`;
                const result = await model.generateContent(prompt);
                translatedText = result.response.text().trim();
                break;
            } catch (err) {
                const msg = err?.message || '';
                console.warn(`[Translation] ${modelName} unavailable:`, msg.slice(0, 120));
                if (msg.includes('API key') || msg.includes('leaked')) break;
            }
        }

        if (translatedText === null) {
            return res.status(503).json({ error: 'Translation service unavailable', translatedText: text, isFallback: true });
        }

        res.json({ translatedText, isFallback: false });
    } catch (error) {
        console.error('[Translation Route Error]:', error?.message || error);
        res.status(500).json({ error: 'Translation Error' });
    }
});

app.use('/api/auth', authRoutes);
app.use('/api/labourers', labourRoutes);
app.use('/api/work', workRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/trash', trashRoutes);
app.use('/api/command-center', commandCenterRoutes);
app.use('/api/users', userRoutes);
app.use('/api/ocr', aiLimiter, ocrRoutes);
app.use('/api/reconciliation', reconciliationRoutes);

// 404 JSON catch-all
app.use((req, res) => {
    res.status(404).json({ error: 'Not Found', message: `Route ${req.method} ${req.originalUrl} not found` });
});

app.use(errorHandler);

module.exports = app;

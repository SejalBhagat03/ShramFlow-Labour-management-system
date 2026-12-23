const express = require('express');
const cors = require('cors');
require('dotenv').config();
const helmet = require('helmet');
const supabase = require('./config/supabase');
const AppError = require('./core/AppError');
const { errorHandler } = require('./middlewares/errorMiddleware');
const { requestLogger } = require('./middlewares/requestLogger');
const { apiLimiter } = require('./middlewares/rateLimiters');

const app = express();

// Security & Correlation Middlewares
app.use(helmet());
app.use(requestLogger);

const allowedOrigins = (process.env.FRONTEND_URL || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true); // Allow non-browser clients (curl, mobile apps, health probes)
        if (allowedOrigins.includes(origin)) return callback(null, true);
        if (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
            return callback(null, true);
        }
        return callback(AppError.forbidden('Origin not allowed by CORS policy', 'CORS_FORBIDDEN'));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-organization-id', 'Idempotency-Key', 'If-Match', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'X-Idempotent-Replay']
}));

// Keep default body limit tight; OCR base64 endpoint opts into a larger cap on both /api and /api/v1
app.use(['/api/ocr/parse-diary', '/api/v1/ocr/parse-diary'], express.json({ limit: '15mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ limit: '2mb', extended: true }));

// Coarse global IP limiter (DoS protection); authenticated per-user limiters run after protect()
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
const aiRoutes = require('./modules/ai/aiRoutes');

const apiRouter = express.Router();

// Health Route (verifies DB reachability without exposing secret-key presence flags)
apiRouter.get('/health', async (_req, res) => {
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

// Independent, provider-agnostic AI module (POST /chat, POST /translate)
apiRouter.use('/', aiRoutes);

apiRouter.use('/auth', authRoutes);
apiRouter.use('/labourers', labourRoutes);
apiRouter.use('/work', workRoutes);
apiRouter.use('/history', historyRoutes);
apiRouter.use('/payment', paymentRoutes);
apiRouter.use('/audit', auditRoutes);
apiRouter.use('/projects', projectRoutes);
apiRouter.use('/trash', trashRoutes);
apiRouter.use('/command-center', commandCenterRoutes);
apiRouter.use('/users', userRoutes);
apiRouter.use('/ocr', ocrRoutes);
apiRouter.use('/reconciliation', reconciliationRoutes);

// Mount versioned /api/v1 alias for future mobile/API clients alongside backward-compatible /api
app.use('/api/v1', apiRouter);
app.use('/api', apiRouter);

// 404 JSON catch-all (preserves existing { error: 'Not Found', message } contract)
app.use((req, res) => {
    const payload = {
        error: 'Not Found',
        message: `Route ${req.method} ${req.originalUrl} not found`,
        code: 'ROUTE_NOT_FOUND'
    };
    if (req.requestId) payload.requestId = req.requestId;
    res.status(404).json(payload);
});

app.use(errorHandler);

module.exports = app;

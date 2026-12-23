const pino = require('pino');
const supabase = require('../config/supabase');

const REDACT_PATHS = [
    'req.headers.authorization',
    'req.headers.cookie',
    'authorization',
    'password',
    '*.password',
    'token',
    '*.token',
    'access_token',
    '*.access_token',
    'refresh_token',
    '*.refresh_token',
    'razorpay_signature',
    '*.razorpay_signature',
    'apiKey',
    '*.apiKey',
    'SUPABASE_SERVICE_ROLE_KEY',
    'RAZORPAY_KEY_SECRET',
    'GEMINI_API_KEY',
    'email',
    '*.email',
    'phone',
    '*.phone'
];

function createLogger(overrides = {}, destination = undefined) {
    const nodeEnv = process.env.NODE_ENV || 'development';
    const defaultLevel = nodeEnv === 'test' ? 'silent' : (nodeEnv === 'production' ? 'info' : 'debug');

    const baseConfig = {
        level: process.env.LOG_LEVEL || defaultLevel,
        base: {
            service: 'shramflow-api',
            env: nodeEnv
        },
        redact: {
            paths: REDACT_PATHS,
            censor: '[REDACTED]'
        },
        timestamp: pino.stdTimeFunctions.isoTime,
        ...overrides
    };

    if (destination) {
        return pino(baseConfig, destination);
    }

    // Use pino-pretty only in local development when installed as a devDependency
    if (nodeEnv === 'development' && !overrides.transport) {
        try {
            require.resolve('pino-pretty');
            baseConfig.transport = {
                target: 'pino-pretty',
                options: {
                    colorize: true,
                    translateTime: 'SYS:standard',
                    ignore: 'pid,hostname'
                }
            };
        } catch {
            // Fall back to standard JSON output if pino-pretty is unavailable
        }
    }

    return pino(baseConfig);
}

const logger = createLogger();

/**
 * logAudit
 * Internal utility to log system actions to the audit_logs table.
 */
const logAudit = async ({
    req,
    action,
    entityType,
    entityId,
    oldValue = null,
    newValue = null
}) => {
    try {
        const { error } = await supabase.from('audit_logs').insert({
            organization_id: req.orgId,
            user_id: req.user.id,
            action,
            entity_type: entityType,
            entity_id: entityId,
            old_value: oldValue,
            new_value: newValue,
            ip_address: req.ip,
            user_agent: req.headers['user-agent']
        });

        if (error) {
            (req?.log || logger).error({ err: error, action, entityType, entityId }, 'Audit log insert error');
        }
    } catch (err) {
        (req?.log || logger).error({ err, action, entityType, entityId }, 'Failed to log audit activity');
    }
};

module.exports = { logger, createLogger, logAudit, REDACT_PATHS };

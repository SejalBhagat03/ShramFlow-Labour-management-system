require('dotenv').config();
const { validateEnv } = require('./config/env');
const { logger } = require('./utils/logger');

let validated;
try {
    validated = validateEnv();
} catch (err) {
    logger.fatal({ err, issues: err.issues }, 'Startup environment validation failed');
    process.exit(1);
}

for (const warning of validated.warnings) {
    logger.warn(warning);
}

const app = require('./app');

const PORT = validated.env.PORT;

const server = app.listen(PORT, () => {
    logger.info({ port: PORT, env: validated.env.NODE_ENV }, 'ShramFlow backend listening');
});

function shutdown(signal) {
    logger.info({ signal }, 'Received shutdown signal; closing server gracefully');
    server.close(() => {
        logger.info('HTTP server closed');
        process.exit(0);
    });
    setTimeout(() => {
        logger.error('Forced exit after graceful shutdown timeout');
        process.exit(1);
    }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'Unhandled promise rejection');
});

process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'Uncaught exception; exiting');
    process.exit(1);
});

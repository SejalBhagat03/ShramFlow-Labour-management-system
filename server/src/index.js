const app = require('./app');

const PORT = process.env.PORT || 5000;

const server = app.listen(PORT, () => {
    console.log(`[Server] ShramFlow Backend running on port ${PORT}`);
});

function shutdown(signal) {
    console.log(`[Server] Received ${signal}. Closing server gracefully...`);
    server.close(() => {
        console.log('[Server] HTTP server closed.');
        process.exit(0);
    });
    setTimeout(() => {
        console.error('[Server] Forced exit after graceful shutdown timeout.');
        process.exit(1);
    }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
    console.error('[Server] Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('[Server] Uncaught Exception:', err);
    process.exit(1);
});

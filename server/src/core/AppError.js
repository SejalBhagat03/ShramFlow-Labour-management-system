class AppError extends Error {
    constructor(message, statusCode = 500, code = null, details = null) {
        super(message);
        this.name = 'AppError';
        this.statusCode = statusCode;
        this.status = `${statusCode}`.startsWith('4') ? 'fail' : 'error';
        this.isOperational = true;
        if (code) this.code = code;
        if (details !== null && details !== undefined) this.details = details;

        Error.captureStackTrace(this, this.constructor);
    }

    static badRequest(message, code = 'BAD_REQUEST', details = null) {
        return new AppError(message, 400, code, details);
    }

    static unauthorized(message = 'Not authorized', code = 'UNAUTHORIZED') {
        return new AppError(message, 401, code);
    }

    static forbidden(message = 'Forbidden', code = 'FORBIDDEN') {
        return new AppError(message, 403, code);
    }

    static notFound(message = 'Resource not found', code = 'NOT_FOUND') {
        return new AppError(message, 404, code);
    }

    static conflict(message, code = 'CONFLICT', details = null) {
        return new AppError(message, 409, code, details);
    }

    static payloadTooLarge(message = 'Payload too large', code = 'PAYLOAD_TOO_LARGE') {
        return new AppError(message, 413, code);
    }

    static tooManyRequests(message = 'Too many requests', code = 'RATE_LIMITED') {
        return new AppError(message, 429, code);
    }

    static serviceUnavailable(message = 'Service unavailable', code = 'SERVICE_UNAVAILABLE') {
        return new AppError(message, 503, code);
    }
}

module.exports = AppError;

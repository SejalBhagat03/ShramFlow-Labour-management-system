const { logger } = require('../utils/logger');

exports.errorHandler = (err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }

    let statusCode = 500;
    let errorLabel = err?.name || 'Internal Server Error';
    let message = 'Something went wrong on the server';
    let code = err?.code || null;
    let details = undefined;

    if (err?.isOperational && Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
        statusCode = err.statusCode;
        message = err.message || message;
        if (err.details !== undefined) details = err.details;
    } else if (err?.name === 'ZodError' && Array.isArray(err.issues)) {
        statusCode = 400;
        errorLabel = 'ValidationError';
        code = 'VALIDATION_ERROR';
        details = err.issues.map(i => ({
            path: i.path.join('.'),
            message: i.message
        }));
        message = details.length > 0 ? `Validation failed: ${details[0].path ? `${details[0].path} ` : ''}${details[0].message}` : 'Validation failed';
    } else if (err?.type === 'entity.parse.failed') {
        statusCode = 400;
        errorLabel = 'BadRequest';
        code = 'INVALID_JSON';
        message = 'Malformed JSON request body';
    } else if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
        statusCode = err.statusCode;
        message = err.message || message;
    } else if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
        statusCode = err.status;
        message = err.message || message;
    } else if (err?.name === 'MulterError') {
        statusCode = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        errorLabel = 'UploadError';
        code = err.code || 'UPLOAD_ERROR';
        message = err.message || 'Invalid file upload';
    } else if (err?.code === 'PGRST116') {
        statusCode = 404;
        errorLabel = 'NotFound';
        code = 'NOT_FOUND';
        message = 'Requested resource not found';
    } else if (err?.code === '23505') {
        statusCode = 409;
        errorLabel = 'Conflict';
        code = 'CONFLICT';
        message = 'A record with these unique values already exists';
    } else if (err?.code === '22P02') {
        statusCode = 400;
        errorLabel = 'BadRequest';
        code = 'INVALID_IDENTIFIER';
        message = 'Invalid identifier or value syntax';
    } else if (process.env.NODE_ENV === 'development' && err?.message) {
        message = err.message;
    }

    const log = req?.log || logger;
    if (statusCode >= 500) {
        log.error({ err, statusCode, code }, 'Unhandled server error');
    } else {
        log.warn({ statusCode, code, errorLabel, message }, 'Request error');
    }

    // Preserve top-level { error, message } contract for web and mobile clients
    const payload = { error: statusCode >= 500 ? errorLabel : message, message };
    if (statusCode < 500 && err?.name && err.name !== 'AppError' && errorLabel !== message) {
        payload.error = errorLabel;
    }
    if (code) payload.code = code;
    if (err?.serverRecord !== undefined) payload.serverRecord = err.serverRecord;
    if (details !== undefined) {
        payload.details = details;
    } else if (process.env.NODE_ENV === 'development' && err?.stack && statusCode >= 500) {
        payload.details = err.stack;
    }
    if (req?.requestId) payload.requestId = req.requestId;

    res.status(statusCode).json(payload);
};

exports.errorHandler = (err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }

    let statusCode = 500;
    let errorLabel = err?.name || 'Internal Server Error';
    let message = 'Something went wrong on the server';

    if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
        statusCode = err.statusCode;
        message = err.message || message;
    } else if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
        statusCode = err.status;
        message = err.message || message;
    } else if (err?.name === 'MulterError') {
        statusCode = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        errorLabel = 'UploadError';
        message = err.message || 'Invalid file upload';
    } else if (err?.code === 'PGRST116') {
        statusCode = 404;
        errorLabel = 'NotFound';
        message = 'Requested resource not found';
    } else if (process.env.NODE_ENV === 'development' && err?.message) {
        message = err.message;
    }

    if (statusCode >= 500) {
        console.error('[ErrorHandler]', err?.stack || err);
    }

    const payload = { error: errorLabel, message };
    if (process.env.NODE_ENV === 'development' && err?.stack) {
        payload.details = err.stack;
    }

    res.status(statusCode).json(payload);
};

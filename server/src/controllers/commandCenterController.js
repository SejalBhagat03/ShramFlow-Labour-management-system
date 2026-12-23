const commandCenterService = require('../services/commandCenterService');
const AppError = require('../core/AppError');
const { logger } = require('../utils/logger');

/**
 * commandCenterController
 * Exposes intelligent insights to the supervisor.
 */
exports.getDashboardData = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return next(AppError.forbidden('Organization context required', 'ORG_REQUIRED'));
        }

        const data = await commandCenterService.getInsights(req.orgId, req.user.id);
        res.json(data);
    } catch (error) {
        (req.log || logger).error({ err: error }, 'CommandCenter controller error');
        next(error);
    }
};

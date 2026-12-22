const supabase = require('../config/supabase');
const { getISTDateString } = require('../utils/helpers');

/**
 * IntelligenceService
 * Predictive analytics and business intelligence logic for ShramFlow.
 */
class IntelligenceService {
    async getProjectHealth(projectId, orgId) {
        let projectQuery = supabase
            .from('projects')
            .select('*')
            .eq('id', projectId)
            .or('is_deleted.eq.false,is_deleted.is.null');

        if (orgId) {
            projectQuery = projectQuery.eq('organization_id', orgId);
        }

        const { data: project, error: pError } = await projectQuery.maybeSingle();
        if (pError || !project) throw new Error('Project not found');

        const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

        let historyQuery = supabase
            .from('work_entries')
            .select('date, meters, labourer_id')
            .eq('project_id', projectId)
            .gte('date', getISTDateString(fourteenDaysAgo))
            .eq('status', 'approved')
            .eq('is_deleted', false);

        if (orgId) {
            historyQuery = historyQuery.eq('organization_id', orgId);
        }

        const { data: history } = await historyQuery;

        const dailyTotals = {};
        const labourerDays = new Set();

        (history || []).forEach(entry => {
            dailyTotals[entry.date] = (dailyTotals[entry.date] || 0) + Number(entry.meters || 0);
            labourerDays.add(`${entry.date}-${entry.labourer_id}`);
        });

        const activeDaysCount = Object.keys(dailyTotals).length || 1;
        const totalWorkInPeriod = Object.values(dailyTotals).reduce((a, b) => a + b, 0);
        const avgDailyVelocity = totalWorkInPeriod / activeDaysCount;

        const avgWorkPerPersonPerDay = labourerDays.size > 0
            ? totalWorkInPeriod / labourerDays.size
            : 10;

        const remainingWork = Math.max(0, (project.total_work_target || 0) - (project.total_work_done || 0));
        const daysToComplete = avgDailyVelocity > 0 ? remainingWork / avgDailyVelocity : Infinity;

        const today = new Date();
        const deadline = project.end_date ? new Date(project.end_date) : null;
        const daysUntilDeadline = deadline ? Math.ceil((deadline - today) / (1000 * 60 * 60 * 24)) : null;

        let healthStatus = 'Healthy';
        let recommendation = 'Maintain current pace.';
        let riskLevel = 'low';

        if (daysUntilDeadline !== null && remainingWork > 0) {
            if (daysUntilDeadline <= 0) {
                healthStatus = 'Overdue';
                riskLevel = 'high';
                recommendation = 'Project deadline has passed. Review timeline and reassign workforce immediately.';
            } else if (daysToComplete > daysUntilDeadline) {
                healthStatus = 'At Risk';
                riskLevel = 'high';
                const requiredVelocity = remainingWork / daysUntilDeadline;
                const additionalManpower = Math.ceil((requiredVelocity - avgDailyVelocity) / avgWorkPerPersonPerDay);
                recommendation = `Add ${additionalManpower > 0 ? additionalManpower : 1} more labourers to meet the deadline.`;
            } else if (daysToComplete > daysUntilDeadline * 0.8) {
                healthStatus = 'Borderline';
                riskLevel = 'medium';
                recommendation = 'Consider increasing daily targets slightly.';
            }
        }

        const predictedEndDate = new Date();
        if (Number.isFinite(daysToComplete)) {
            predictedEndDate.setDate(predictedEndDate.getDate() + Math.ceil(daysToComplete));
        }

        return {
            projectId,
            metrics: {
                avgDailyVelocity: avgDailyVelocity.toFixed(1),
                remainingWork,
                daysToComplete: Number.isFinite(daysToComplete) ? Math.ceil(daysToComplete) : 'N/A',
                avgWorkPerPersonPerDay: avgWorkPerPersonPerDay.toFixed(1)
            },
            prediction: {
                healthStatus,
                riskLevel,
                predictedEndDate: Number.isFinite(daysToComplete) ? getISTDateString(predictedEndDate) : 'Unknown',
                isOverdue: daysUntilDeadline !== null && daysUntilDeadline < 0,
                daysDifference: daysUntilDeadline !== null && Number.isFinite(daysToComplete)
                    ? Math.ceil(daysToComplete - daysUntilDeadline)
                    : 0
            },
            recommendation
        };
    }
}

module.exports = new IntelligenceService();

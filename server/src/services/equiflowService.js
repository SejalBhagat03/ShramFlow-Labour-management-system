const supabase = require('../config/supabase');
const { getISTDateString } = require('../utils/helpers');

const ROLE_WEIGHTS = {
    'Lead': 1.5,
    'Electrician': 1.4,
    'Fitter': 1.3,
    'Helper': 1.0,
    'Trainee': 0.8
};

/**
 * EquiFlow Service
 * Intelligent labor distribution algorithm.
 */
class EquiFlowService {
    async calculateSmartDistribution(labourIds, totalQuantity, orgId, manualWeights = {}) {
        if (!labourIds || labourIds.length === 0) return [];

        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

        const [historyRes, labourDetailsRes] = await Promise.all([
            supabase
                .from('work_entries')
                .select('labourer_id, work_done, meters, date')
                .in('labourer_id', labourIds)
                .eq('organization_id', orgId)
                .gte('date', getISTDateString(thirtyDaysAgo))
                .eq('is_deleted', false),
            supabase
                .from('labourers')
                .select('id, role, name')
                .eq('organization_id', orgId)
                .eq('is_deleted', false)
                .in('id', labourIds)
        ]);

        const history = historyRes.data || [];
        const labourDetails = labourDetailsRes.data || [];

        const stats = {};
        labourIds.forEach(id => {
            const detail = labourDetails.find(l => l.id === id);
            stats[id] = {
                name: detail?.name || 'Worker',
                role: detail?.role || 'Helper',
                totalWork: 0,
                daysActive: 0,
                velocity: 1,
                recentLoad: 0,
                burnoutRisk: 0
            };
        });

        const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

        history.forEach(entry => {
            const val = Number(entry.work_done || entry.meters || 0);
            const entryDate = new Date(entry.date);

            if (stats[entry.labourer_id]) {
                stats[entry.labourer_id].totalWork += val;
                stats[entry.labourer_id].daysActive += 1;

                if (entryDate >= threeDaysAgo) {
                    stats[entry.labourer_id].recentLoad += val;
                }
            }
        });

        let totalWeight = 0;
        const weights = {};

        labourIds.forEach(id => {
            const s = stats[id];
            const skillWeight = ROLE_WEIGHTS[s.role] || 1.0;
            const avgVelocity = s.daysActive > 0 ? (s.totalWork / s.daysActive) : 5;
            const burnoutPenalty = s.recentLoad > 40 ? 0.7 : 1.0;
            const manualWeight = Number(manualWeights[id]);
            const effectiveManualWeight = Number.isFinite(manualWeight) && manualWeight > 0 ? manualWeight : 1.0;

            const finalWeight = skillWeight * avgVelocity * burnoutPenalty * effectiveManualWeight;
            weights[id] = finalWeight;
            totalWeight += finalWeight;
        });

        const evenShare = totalQuantity / labourIds.length;

        return labourIds.map(id => {
            const share = totalWeight > 0 ? (weights[id] / totalWeight) * totalQuantity : evenShare;
            const s = stats[id];
            return {
                labourer_id: id,
                name: s.name,
                role: s.role,
                suggested_quantity: Math.round(share * 100) / 100,
                metrics: {
                    skill_multiplier: (ROLE_WEIGHTS[s.role] || 1.0).toFixed(1),
                    avg_velocity: (s.daysActive > 0 ? (s.totalWork / s.daysActive) : 5).toFixed(1),
                    burnout_risk: s.recentLoad > 40 ? 'High' : 'Low'
                }
            };
        });
    }

    async getOverworkedAlerts(orgId) {
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        const { data: recentWork } = await supabase
            .from('work_entries')
            .select('labourer_id, work_done, meters, labourers(name)')
            .eq('organization_id', orgId)
            .gte('date', getISTDateString(sevenDaysAgo))
            .eq('is_deleted', false);

        const summary = {};
        (recentWork || []).forEach(w => {
            const id = w.labourer_id;
            if (!summary[id]) summary[id] = { name: w.labourers?.name || 'Worker', total: 0 };
            summary[id].total += Number(w.work_done || w.meters || 0);
        });

        return Object.entries(summary)
            .filter(([, data]) => data.total > 80)
            .map(([id, data]) => ({
                labourer_id: id,
                name: data.name,
                total_work: data.total,
                risk: 'High Burnout Risk'
            }));
    }
}

module.exports = new EquiFlowService();

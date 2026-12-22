const supabase = require('../config/supabase');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { extractJsonArray } = require('../utils/helpers');

class ReconciliationService {
    constructor() {
        this._genAI = null;
    }

    getGenAI() {
        if (!process.env.GEMINI_API_KEY) return null;
        if (!this._genAI) {
            this._genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        }
        return this._genAI;
    }

    _buildFallback(claims, stats) {
        return claims.map(claim => {
            const stat = stats[claim.labourer_id];
            const avgWork = stat && stat.days.size > 0 ? (stat.totalWork / stat.days.size) : 0;
            const claimed = Number(claim.meters || claim.work_done || 0);

            let trustScore = 100;
            let flag = null;
            let adjustedAmount = claimed;

            if (avgWork > 0 && claimed > avgWork * 1.5) {
                trustScore = 50;
                flag = 'Claim is 50% higher than historical average';
                adjustedAmount = Math.round(avgWork * 1.2 * 100) / 100;
            } else if (claimed > 30) {
                trustScore = 30;
                flag = 'Exceeds absolute daily maximum limits';
                adjustedAmount = 25;
            }

            return {
                ...claim,
                reconciliation: { trustScore, adjustedAmount, flag }
            };
        });
    }

    /**
     * Reconciles a batch of submitted work entries (claims) against historical daily averages.
     */
    async reconcileClaims(claims, orgId) {
        if (!claims || claims.length === 0) return [];

        const labourerIds = [...new Set(claims.map(c => c.labourer_id))];

        const { data: history, error: historyError } = await supabase
            .from('work_entries')
            .select('labourer_id, date, meters, work_done')
            .in('labourer_id', labourerIds)
            .eq('status', 'approved')
            .eq('organization_id', orgId)
            .eq('is_deleted', false);

        if (historyError) {
            console.warn('[ReconciliationService] History fetch failed:', historyError.message);
        }

        // Compute true per-day averages (grouped by distinct date)
        const stats = {};
        if (history) {
            history.forEach(h => {
                const id = h.labourer_id;
                const value = Number(h.meters || h.work_done || 0);
                if (!stats[id]) stats[id] = { totalWork: 0, days: new Set() };
                stats[id].totalWork += value;
                if (h.date) stats[id].days.add(h.date);
            });
        }

        const genAI = this.getGenAI();
        if (!genAI) {
            return this._buildFallback(claims, stats);
        }

        const enrichedClaims = claims.map(claim => {
            const stat = stats[claim.labourer_id];
            const avgWork = stat && stat.days.size > 0 ? (stat.totalWork / stat.days.size) : 0;
            return {
                ...claim,
                historicalAvgDailyWork: avgWork
            };
        });

        const prompt = `
You are an AI Reconciliation Engine for a construction management app.
Analyze the following labour work claims.
For each claim, you have the claimed amount (meters or work_done) and the labourer's historical average daily work (historicalAvgDailyWork).

Calculate a "trustScore" (0-100) based on how realistic the claim is compared to the historical average and typical human limits (e.g., digging 50m in a day is unlikely).
If the claim is highly suspicious or impossible, suggest an "adjustedAmount" that is more realistic, and set a "flag" describing the issue.
If the claim is reasonable, adjustedAmount should be equal to the claimed amount, and flag should be null.

Input Claims Data (JSON):
${JSON.stringify(enrichedClaims.map(c => ({
    id: c.id,
    labourerId: c.labourer_id,
    claimedWork: c.meters || c.work_done || 0,
    historicalAvg: c.historicalAvgDailyWork
})), null, 2)}

Output ONLY a JSON array of objects with keys: "id", "trustScore", "adjustedAmount", "flag".
Do not include markdown blocks.
`;

        try {
            const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });
            const result = await model.generateContent(prompt);
            const aiAnalysis = extractJsonArray(result.response.text());

            if (!aiAnalysis) {
                throw new Error('AI returned malformed JSON array');
            }

            return claims.map(claim => {
                const analysis = aiAnalysis.find(a => a.id === claim.id);
                return {
                    ...claim,
                    reconciliation: analysis ? {
                        trustScore: analysis.trustScore,
                        adjustedAmount: analysis.adjustedAmount,
                        flag: analysis.flag
                    } : null
                };
            });
        } catch (error) {
            console.error('[ReconciliationService] AI Error, using rules fallback:', error.message);
            return this._buildFallback(claims, stats);
        }
    }
}

module.exports = new ReconciliationService();

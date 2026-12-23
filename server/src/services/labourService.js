const supabase = require('../config/supabase');
const { toPaise, fromPaise } = require('../utils/helpers');
const { logger } = require('../utils/logger');

/**
 * LabourService
 * Handles complex business logic for labour-related financial data.
 */
class LabourService {
    /**
     * Get a comprehensive ledger for a specific labourer using the Transaction Engine
     * @param {string} labourId 
     * @param {string} orgId 
     * @returns {Promise<Object>}
     */
    async getLabourLedger(labourId, orgId) {
        // 1. Fetch labourer details
        const { data: labour, error: labourError } = await supabase
            .from('labourers')
            .select('*')
            .eq('id', labourId)
            .eq('organization_id', orgId)
            .single();

        if (labourError) throw labourError;

        // 2. Fetch all transactions from the unified ledger
        const { data: transactions, error: ledgerError } = await supabase
            .from('labour_ledger')
            .select('*')
            .eq('labourer_id', labourId)
            .order('created_at', { ascending: true }); // ASC for correct running balance calculation

        if (ledgerError) throw ledgerError;

        // 3. Calculate running balance and summaries using integer paise (avoids float drift)
        let runningBalancePaise = 0;
        let totalEarnedPaise = 0;
        let totalPaidPaise = 0;
        let totalAdvancesPaise = 0;
        let totalDeductionsPaise = 0;

        const ledgerEntries = (transactions || []).map(tx => {
            const amountPaise = toPaise(tx.amount) ?? 0;

            if (tx.transaction_type === 'CREDIT') {
                runningBalancePaise += amountPaise;
                totalEarnedPaise += amountPaise;
            } else {
                runningBalancePaise -= amountPaise;
                if (tx.category === 'advance') {
                    totalAdvancesPaise += amountPaise;
                } else if (tx.category === 'deduction') {
                    totalDeductionsPaise += amountPaise;
                } else {
                    totalPaidPaise += amountPaise;
                }
            }

            return {
                ...tx,
                running_balance: fromPaise(runningBalancePaise)
            };
        });

        // 4. Sort by most recent for UI presentation
        ledgerEntries.reverse();

        return {
            labourId,
            name: labour.name,
            name_hindi: labour.name_hindi,
            phone: labour.phone,
            totalEarned: fromPaise(totalEarnedPaise),
            totalPaid: fromPaise(totalPaidPaise),
            totalAdvances: fromPaise(totalAdvancesPaise),
            totalDeductions: fromPaise(totalDeductionsPaise),
            balance: fromPaise(runningBalancePaise),
            transactions: ledgerEntries
        };
    }

    /**
     * Get only the current balance for a labourer using optimized RPC
     * @param {string} labourId 
     * @param {string} orgId 
     * @returns {Promise<number>}
     */
    async getLabourBalance(labourId, orgId) {
        try {
            const { data, error } = await supabase.rpc('get_labour_balance', { 
                labour_uuid: labourId 
            });
            
            if (error) throw error;
            return Number(data || 0);
        } catch (error) {
            logger.error({ err: error, labourId }, 'LabourService getLabourBalance error');
            // Fallback to manual calculation if RPC fails
            const ledger = await this.getLabourLedger(labourId, orgId);
            return ledger.balance;
        }
    }
}

module.exports = new LabourService();

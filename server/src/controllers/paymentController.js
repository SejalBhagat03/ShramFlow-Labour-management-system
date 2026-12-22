const Razorpay = require('razorpay');
const crypto = require('crypto');
const supabase = require('../config/supabase');
const { logAudit } = require('../utils/logger');
const { getISTDateString, parsePositiveAmount } = require('../utils/helpers');

const ALLOWED_MANUAL_METHODS = new Set(['cash', 'bank', 'manual_upi', 'upi']);
const SETTLEMENT_CEILING = 15000;

let cachedRzp = null;
function getRazorpayClient() {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
        const err = new Error('Razorpay credentials are not configured on the server');
        err.statusCode = 500;
        throw err;
    }
    if (!cachedRzp) {
        cachedRzp = new Razorpay({
            key_id: process.env.RAZORPAY_KEY_ID,
            key_secret: process.env.RAZORPAY_KEY_SECRET,
        });
    }
    return cachedRzp;
}

/**
 * Constant-time HMAC-SHA256 verification for Razorpay payment signatures.
 */
function verifyRazorpaySignature(orderId, paymentId, signature, secret) {
    if (
        typeof orderId !== 'string' || !orderId ||
        typeof paymentId !== 'string' || !paymentId ||
        typeof signature !== 'string' || !signature ||
        typeof secret !== 'string' || !secret
    ) {
        return false;
    }

    const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(`${orderId}|${paymentId}`)
        .digest('hex');

    const expectedBuf = Buffer.from(expectedHex, 'utf8');
    const providedBuf = Buffer.from(signature, 'utf8');
    if (expectedBuf.length !== providedBuf.length) {
        return false;
    }

    return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

async function ensureLabourerInOrg(labourerId, orgId) {
    const { data, error } = await supabase
        .from('labourers')
        .select('id')
        .eq('id', labourerId)
        .eq('organization_id', orgId)
        .eq('is_deleted', false)
        .maybeSingle();
    if (error) throw error;
    return data;
}

exports.createOrder = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { amount, labourer_id } = req.body;
        const parsedAmount = parsePositiveAmount(amount);

        if (!parsedAmount) {
            return res.status(400).json({ error: 'Amount must be a positive number' });
        }
        if (!labourer_id) {
            return res.status(400).json({ error: 'labourer_id is required' });
        }

        const labourer = await ensureLabourerInOrg(labourer_id, req.orgId);
        if (!labourer) {
            return res.status(404).json({ error: 'Labourer not found in this organization' });
        }

        const rzp = getRazorpayClient();
        const options = {
            amount: Math.round(parsedAmount * 100),
            currency: 'INR',
            receipt: `rcpt_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        };

        const order = await rzp.orders.create(options);

        const { error: dbError } = await supabase
            .from('payments')
            .insert({
                organization_id: req.orgId,
                labourer_id,
                supervisor_id: req.user.id,
                amount: parsedAmount,
                method: 'razorpay',
                razorpay_order_id: order.id,
                status: 'pending',
                transaction_date: getISTDateString()
            });

        if (dbError) {
            console.error('[PaymentController] Orphaned Razorpay order (DB insert failed):', order.id, dbError.message);
            throw dbError;
        }

        res.status(201).json({
            order_id: order.id,
            amount: order.amount,
            currency: order.currency
        });

    } catch (error) {
        next(error);
    }
};

exports.verifyPayment = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ error: 'Missing required Razorpay verification fields' });
        }

        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!secret) {
            return res.status(500).json({ error: 'Razorpay secret is not configured on the server' });
        }

        const { data: paymentRecord, error: fetchError } = await supabase
            .from('payments')
            .select('id, amount, supervisor_id, status')
            .eq('razorpay_order_id', razorpay_order_id)
            .eq('organization_id', req.orgId)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!paymentRecord) {
            return res.status(404).json({ error: 'Payment order not found' });
        }

        // Prevent replay or downgrading an already-paid payment via a forged/bad signature
        if (paymentRecord.status === 'paid') {
            return res.status(200).json({ success: true, alreadyVerified: true });
        }

        const isValid = verifyRazorpaySignature(
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
            secret
        );

        const status = isValid ? 'paid' : 'failed';

        const { data: updatedPayment, error: updateError } = await supabase
            .from('payments')
            .update({
                status,
                razorpay_payment_id,
                payment_verified_at: isValid ? new Date().toISOString() : null
            })
            .eq('id', paymentRecord.id)
            .eq('organization_id', req.orgId)
            .neq('status', 'paid')
            .select()
            .maybeSingle();

        if (updateError) throw updateError;
        if (!updatedPayment) {
            return res.status(200).json({ success: true, alreadyVerified: true });
        }

        await logAudit({
            req,
            action: 'VERIFY_PAYMENT',
            entityType: 'Payment',
            entityId: updatedPayment.id,
            newValue: updatedPayment
        });

        if (isValid) {
            const { error: activityError } = await supabase.from('activities').insert({
                organization_id: req.orgId,
                supervisor_id: paymentRecord.supervisor_id || req.user.id,
                type: 'payment',
                message: `Online payment of ₹${paymentRecord.amount} verified`,
                message_hindi: `₹${paymentRecord.amount} का ऑनलाइन भुगतान सत्यापित हुआ`,
                icon: '💳'
            });
            if (activityError) {
                console.warn('[PaymentController] Activity log failed:', activityError.message);
            }
        }

        res.status(isValid ? 200 : 400).json({ success: isValid });

    } catch (error) {
        next(error);
    }
};

exports.createManualPayment = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { amount, labourer_id, method, transaction_date } = req.body;
        const parsedAmount = parsePositiveAmount(amount);

        if (!parsedAmount || !labourer_id || !method) {
            return res.status(400).json({ error: 'Valid positive amount, labourer_id, and method are required' });
        }
        if (!ALLOWED_MANUAL_METHODS.has(method)) {
            return res.status(400).json({ error: 'Invalid payment method' });
        }

        const labourer = await ensureLabourerInOrg(labourer_id, req.orgId);
        if (!labourer) {
            return res.status(404).json({ error: 'Labourer not found in this organization' });
        }

        const { data, error } = await supabase
            .from('payments')
            .insert({
                organization_id: req.orgId,
                labourer_id,
                supervisor_id: req.user.id,
                amount: parsedAmount,
                method,
                status: 'paid',
                transaction_date: transaction_date || getISTDateString(),
                payment_verified_at: new Date().toISOString()
            })
            .select()
            .single();

        if (error) throw error;

        await logAudit({
            req,
            action: 'CREATE_MANUAL_PAYMENT',
            entityType: 'Payment',
            entityId: data.id,
            newValue: data
        });

        const { error: activityError } = await supabase.from('activities').insert({
            organization_id: req.orgId,
            supervisor_id: req.user.id,
            type: 'payment',
            message: `Manual payment (${method}) of ₹${parsedAmount} recorded`,
            message_hindi: `₹${parsedAmount} का मैनुअल भुगतान (${method}) रिकॉर्ड किया गया`,
            icon: '💰'
        });
        if (activityError) {
            console.warn('[PaymentController] Activity log failed:', activityError.message);
        }

        res.status(201).json(data);
    } catch (error) {
        next(error);
    }
};

/**
 * autoSettlePayments
 * Groups approved unpaid work entries per labourer with race guards and audit logging.
 */
exports.autoSettlePayments = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { project_id, global = false, method = 'cash' } = req.body;
        if (!ALLOWED_MANUAL_METHODS.has(method)) {
            return res.status(400).json({ error: 'Invalid payment method' });
        }

        let query = supabase
            .from('work_entries')
            .select('*')
            .eq('organization_id', req.orgId)
            .eq('status', 'approved')
            .is('payment_id', null)
            .eq('is_deleted', false);

        if (!global && project_id) {
            query = query.eq('project_id', project_id);
        }

        const { data: entries, error: fetchError } = await query;
        if (fetchError) throw fetchError;
        if (!entries || entries.length === 0) {
            return res.status(200).json({ message: 'No pending entries to settle', count: 0 });
        }

        const labourerGroups = {};
        for (const e of entries) {
            const amt = Number(e.amount) || 0;
            if (!labourerGroups[e.labourer_id]) {
                labourerGroups[e.labourer_id] = {
                    total: 0,
                    entryIds: [],
                    projectIds: new Set()
                };
            }
            labourerGroups[e.labourer_id].total += amt;
            labourerGroups[e.labourer_id].entryIds.push(e.id);
            if (e.project_id) labourerGroups[e.labourer_id].projectIds.add(e.project_id);
        }

        const settled = [];
        const flagged = [];

        for (const [labourerId, group] of Object.entries(labourerGroups)) {
            if (group.total <= 0) {
                flagged.push({ labourerId, amount: group.total, reason: 'NON_POSITIVE_TOTAL', entryCount: group.entryIds.length });
                continue;
            }
            if (group.total > SETTLEMENT_CEILING) {
                flagged.push({
                    labourerId,
                    amount: group.total,
                    reason: 'EXCEEDS_AUTO_SETTLE_CEILING',
                    entryCount: group.entryIds.length
                });
                continue;
            }

            const { data: payment, error: pError } = await supabase
                .from('payments')
                .insert({
                    organization_id: req.orgId,
                    labourer_id: labourerId,
                    supervisor_id: req.user.id,
                    project_id: Array.from(group.projectIds)[0] || null,
                    amount: group.total,
                    method,
                    status: 'paid',
                    transaction_date: getISTDateString(),
                    payment_verified_at: new Date().toISOString()
                })
                .select()
                .single();

            if (pError) {
                console.error(`[AutoSettle] Failed for labourer ${labourerId}:`, pError.message);
                flagged.push({ labourerId, amount: group.total, reason: 'DATABASE_ERROR' });
                continue;
            }

            const { data: claimedEntries, error: claimError } = await supabase
                .from('work_entries')
                .update({ payment_id: payment.id, status: 'paid' })
                .in('id', group.entryIds)
                .eq('organization_id', req.orgId)
                .eq('status', 'approved')
                .is('payment_id', null)
                .select('id, amount');

            if (claimError || !claimedEntries || claimedEntries.length === 0) {
                console.error(`[AutoSettle] Failed to link work entries for payment ${payment.id}:`, claimError?.message || 'No unpaid entries left');
                await supabase
                    .from('payments')
                    .update({ status: 'failed' })
                    .eq('id', payment.id)
                    .eq('organization_id', req.orgId);
                flagged.push({ labourerId, amount: group.total, reason: 'CONCURRENT_OR_LINK_FAILURE' });
                continue;
            }

            const claimedTotal = claimedEntries.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
            if (claimedEntries.length !== group.entryIds.length && claimedTotal !== group.total) {
                await supabase
                    .from('payments')
                    .update({ amount: claimedTotal })
                    .eq('id', payment.id)
                    .eq('organization_id', req.orgId);
            }

            await logAudit({
                req,
                action: 'AUTO_SETTLE_PAYMENT',
                entityType: 'Payment',
                entityId: payment.id,
                newValue: { ...payment, amount: claimedTotal, entryIds: claimedEntries.map(e => e.id) }
            });

            settled.push({ labourerId, amount: claimedTotal, payment_id: payment.id });
        }

        res.json({
            success: true,
            summary: {
                total_entries_processed: entries.length,
                labourers_settled: settled.length,
                labourers_flagged: flagged.length,
                total_amount_settled: settled.reduce((sum, s) => sum + s.amount, 0)
            },
            details: { settled, flagged }
        });
    } catch (error) {
        console.error('[AutoSettle] Error:', error.message);
        next(error);
    }
};

exports._verifyRazorpaySignature = verifyRazorpaySignature;
module.exports = exports;

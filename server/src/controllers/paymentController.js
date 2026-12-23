const Razorpay = require('razorpay');
const crypto = require('crypto');
const supabase = require('../config/supabase');
const AppError = require('../core/AppError');
const { logAudit, logger } = require('../utils/logger');
const {
    getISTDateString,
    parsePositiveAmount,
    toPaise,
    fromPaise,
    extractIdempotencyKey
} = require('../utils/helpers');

const ALLOWED_MANUAL_METHODS = new Set(['cash', 'bank', 'manual_upi', 'upi']);
const SETTLEMENT_CEILING = 15000;

function isMissingMigrationError(error) {
    return error?.code === '42703' || error?.code === 'PGRST204' || error?.code === '42883' || error?.code === 'PGRST202';
}

async function findExistingPaymentByKey(orgId, idempotencyKey) {
    const { data, error } = await supabase
        .from('payments')
        .select('*')
        .eq('organization_id', orgId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();
    if (error) throw error;
    return data;
}

let cachedRzp = null;
function getRazorpayClient() {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
        throw new AppError('Razorpay credentials are not configured on the server', 500, 'RAZORPAY_NOT_CONFIGURED');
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
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { key: idempotencyKey, error: idemError } = extractIdempotencyKey(req, req.body?.idempotency_key);
        if (idemError) {
            return next(AppError.badRequest(idemError, 'INVALID_IDEMPOTENCY_KEY'));
        }

        if (idempotencyKey) {
            try {
                const existing = await findExistingPaymentByKey(req.orgId, idempotencyKey);
                if (existing && existing.razorpay_order_id) {
                    res.set('X-Idempotent-Replay', 'true');
                    return res.status(200).json({
                        order_id: existing.razorpay_order_id,
                        amount: toPaise(existing.amount),
                        currency: 'INR',
                        replayed: true
                    });
                }
            } catch (lookupErr) {
                if (isMissingMigrationError(lookupErr)) {
                    return next(AppError.serviceUnavailable('Idempotency migration not applied. Run 20261223_offline_idempotency_and_integrity.sql first.', 'MIGRATION_REQUIRED'));
                }
                throw lookupErr;
            }
        }

        const { amount, labourer_id } = req.body;
        const parsedAmount = parsePositiveAmount(amount);
        const amountPaise = toPaise(parsedAmount);

        if (!parsedAmount || !amountPaise || amountPaise <= 0) {
            return next(AppError.badRequest('Amount must be a positive number', 'INVALID_AMOUNT'));
        }
        if (!labourer_id) {
            return next(AppError.badRequest('labourer_id is required', 'MISSING_LABOURER_ID'));
        }

        const labourer = await ensureLabourerInOrg(labourer_id, req.orgId);
        if (!labourer) {
            return next(AppError.notFound('Labourer not found in this organization'));
        }

        const rzp = getRazorpayClient();
        const options = {
            amount: amountPaise,
            currency: 'INR',
            receipt: `rcpt_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        };

        const order = await rzp.orders.create(options);

        const insertPayload = {
            organization_id: req.orgId,
            labourer_id,
            supervisor_id: req.user.id,
            amount: fromPaise(amountPaise),
            method: 'razorpay',
            razorpay_order_id: order.id,
            status: 'pending',
            transaction_date: getISTDateString()
        };
        if (idempotencyKey) {
            insertPayload.idempotency_key = idempotencyKey;
        }

        const { error: dbError } = await supabase
            .from('payments')
            .insert(insertPayload);

        if (dbError) {
            if (dbError.code === '23505' && idempotencyKey) {
                const existing = await findExistingPaymentByKey(req.orgId, idempotencyKey);
                if (existing && existing.razorpay_order_id) {
                    res.set('X-Idempotent-Replay', 'true');
                    return res.status(200).json({
                        order_id: existing.razorpay_order_id,
                        amount: toPaise(existing.amount),
                        currency: 'INR',
                        replayed: true
                    });
                }
            }
            (req.log || logger).error({ orderId: order.id, err: dbError.message }, 'Orphaned Razorpay order (DB insert failed)');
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
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return next(AppError.badRequest('Missing required Razorpay verification fields', 'MISSING_FIELDS'));
        }

        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!secret) {
            return next(new AppError('Razorpay secret is not configured on the server', 500, 'RAZORPAY_NOT_CONFIGURED'));
        }

        const { data: paymentRecord, error: fetchError } = await supabase
            .from('payments')
            .select('id, amount, supervisor_id, status')
            .eq('razorpay_order_id', razorpay_order_id)
            .eq('organization_id', req.orgId)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!paymentRecord) {
            return next(AppError.notFound('Payment order not found'));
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
                (req.log || logger).warn({ err: activityError.message }, 'PaymentController activity log failed');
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
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { key: idempotencyKey, error: idemError } = extractIdempotencyKey(req, req.body?.idempotency_key);
        if (idemError) {
            return next(AppError.badRequest(idemError, 'INVALID_IDEMPOTENCY_KEY'));
        }

        if (idempotencyKey) {
            try {
                const existing = await findExistingPaymentByKey(req.orgId, idempotencyKey);
                if (existing) {
                    res.set('X-Idempotent-Replay', 'true');
                    return res.status(200).json(existing);
                }
            } catch (lookupErr) {
                if (isMissingMigrationError(lookupErr)) {
                    return next(AppError.serviceUnavailable('Idempotency migration not applied. Run 20261223_offline_idempotency_and_integrity.sql first.', 'MIGRATION_REQUIRED'));
                }
                throw lookupErr;
            }
        }

        const { amount, labourer_id, method, transaction_date } = req.body;
        const parsedAmount = parsePositiveAmount(amount);
        const amountPaise = toPaise(parsedAmount);
        const normalizedAmount = fromPaise(amountPaise);

        if (!parsedAmount || !amountPaise || amountPaise <= 0 || !labourer_id || !method) {
            return next(AppError.badRequest('Valid positive amount, labourer_id, and method are required', 'INVALID_PAYMENT'));
        }
        if (!ALLOWED_MANUAL_METHODS.has(method)) {
            return next(AppError.badRequest('Invalid payment method', 'INVALID_METHOD'));
        }

        const labourer = await ensureLabourerInOrg(labourer_id, req.orgId);
        if (!labourer) {
            return next(AppError.notFound('Labourer not found in this organization'));
        }

        const insertPayload = {
            organization_id: req.orgId,
            labourer_id,
            supervisor_id: req.user.id,
            amount: normalizedAmount,
            method,
            status: 'paid',
            transaction_date: transaction_date || getISTDateString(),
            payment_verified_at: new Date().toISOString()
        };
        if (idempotencyKey) {
            insertPayload.idempotency_key = idempotencyKey;
        }

        const { data, error } = await supabase
            .from('payments')
            .insert(insertPayload)
            .select()
            .single();

        if (error) {
            if (error.code === '23505' && idempotencyKey) {
                const existing = await findExistingPaymentByKey(req.orgId, idempotencyKey);
                if (existing) {
                    res.set('X-Idempotent-Replay', 'true');
                    return res.status(200).json(existing);
                }
            }
            if (isMissingMigrationError(error) && idempotencyKey) {
                return next(AppError.serviceUnavailable('Idempotency migration not applied. Run 20261223_offline_idempotency_and_integrity.sql first.', 'MIGRATION_REQUIRED'));
            }
            throw error;
        }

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
            message: `Manual payment (${method}) of ₹${normalizedAmount} recorded`,
            message_hindi: `₹${normalizedAmount} का मैनुअल भुगतान (${method}) रिकॉर्ड किया गया`,
            icon: '💰'
        });
        if (activityError) {
            (req.log || logger).warn({ err: activityError.message }, 'PaymentController activity log failed');
        }

        res.status(201).json(data);
    } catch (error) {
        next(error);
    }
};

/**
 * autoSettlePayments
 * Delegates settlement to the atomic Postgres RPC settle_work_entries_atomic()
 * so row locking, NUMERIC(12,2) math, payment insert, work-entry linking,
 * audit logging, and idempotency caching execute in one database transaction.
 * Fails closed (503) if the RPC migration has not been applied.
 */
exports.autoSettlePayments = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { key: idempotencyKey, error: idemError } = extractIdempotencyKey(req, req.body?.idempotency_key);
        if (idemError) {
            return next(AppError.badRequest(idemError, 'INVALID_IDEMPOTENCY_KEY'));
        }

        const { project_id, global = false, method = 'cash' } = req.body;
        if (!ALLOWED_MANUAL_METHODS.has(method)) {
            return next(AppError.badRequest('Invalid payment method', 'INVALID_METHOD'));
        }

        if (!global && project_id) {
            const { data: project, error: projErr } = await supabase
                .from('projects')
                .select('id, is_deleted')
                .eq('id', project_id)
                .eq('organization_id', req.orgId)
                .maybeSingle();

            if (projErr) throw projErr;
            if (!project || project.is_deleted === true) {
                return next(AppError.notFound('Project not found in this organization'));
            }
        }

        const { data, error } = await supabase.rpc('settle_work_entries_atomic', {
            _org_id: req.orgId,
            _supervisor_id: req.user.id,
            _project_id: (!global && project_id) ? project_id : null,
            _global: Boolean(global),
            _method: method,
            _ceiling: SETTLEMENT_CEILING,
            _transaction_date: getISTDateString(),
            _idempotency_key: idempotencyKey
        });

        if (error) {
            if (isMissingMigrationError(error)) {
                return next(AppError.serviceUnavailable('Atomic settlement RPC is not deployed. Apply migration 20261223_offline_idempotency_and_integrity.sql first.', 'MIGRATION_REQUIRED'));
            }
            throw error;
        }

        if (data?.replayed === true) {
            res.set('X-Idempotent-Replay', 'true');
        }

        res.status(200).json(data);
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'PaymentController autoSettle error');
        next(error);
    }
};

exports._verifyRazorpaySignature = verifyRazorpaySignature;
module.exports = exports;

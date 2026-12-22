import { supabase } from '@/api/supabase';
import { API_BASE } from '@/api/api';

/**
 * PaymentService
 * Handles communication with the Express backend for Razorpay and manual payments.
 */
export const paymentService = {
    async createOrder(amount, labourerId, supervisorId) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;
        if (!token) throw new Error('Authentication required');

        const response = await fetch(`${API_BASE}/api/payment/create-order`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                amount,
                labourer_id: labourerId,
                supervisor_id: supervisorId,
            }),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || error.message || 'Failed to create order');
        }

        return await response.json();
    },

    async verifyPayment(razorpayResponse) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;
        if (!token) throw new Error('Authentication required');

        const response = await fetch(`${API_BASE}/api/payment/verify`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                razorpay_order_id: razorpayResponse.razorpay_order_id,
                razorpay_payment_id: razorpayResponse.razorpay_payment_id,
                razorpay_signature: razorpayResponse.razorpay_signature,
            }),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || error.message || 'Payment verification failed');
        }

        return await response.json();
    },

    async createManualPayment(paymentData) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;
        if (!token) throw new Error('Authentication required');

        const response = await fetch(`${API_BASE}/api/payment/manual`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(paymentData),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || error.message || 'Failed to record manual payment');
        }

        return await response.json();
    },

    /**
     * Settle a labourer's pending balance via a manual payment entry.
     */
    async bulkSettleEntries(labourerId, amount, method = 'cash') {
        const numericAmount = Number(amount);
        if (!labourerId || !Number.isFinite(numericAmount) || numericAmount <= 0) {
            throw new Error('A valid positive balance and labourer ID are required');
        }
        return await this.createManualPayment({
            labourer_id: labourerId,
            amount: numericAmount,
            method
        });
    },

    async autoSettle(params = { global: true, method: 'cash' }) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;
        if (!token) throw new Error('Authentication required');

        const response = await fetch(`${API_BASE}/api/payment/auto-settle`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(params),
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || error.message || 'Auto-settlement failed');
        }

        return await response.json();
    }
};

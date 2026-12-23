const { z } = require('zod');

/**
 * Strips PostgREST filter syntax metacharacters (, ( ) % * \ " ' ;) so user
 * search input can never alter .or(...) filter structure.
 */
function sanitizeSearchTerm(raw) {
    if (typeof raw !== 'string') return '';
    return raw
        .replace(/[,()%*\\"'`;]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100);
}

const uuidSchema = z.uuid('Must be a valid UUID');

const optionalNullableUuid = z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    uuidSchema.optional()
);

const isoDateSchema = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must use YYYY-MM-DD format');

const optionalPositiveNumber = z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().finite().positive('Must be a positive number').optional()
);

const optionalNonNegativeNumber = z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().finite().min(0, 'Must be a non-negative number').optional()
);

const positiveNumber = z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().finite().positive('Must be a positive number')
);

const nonNegativeNumber = z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().finite().min(0, 'Must be a non-negative number')
);

const idempotencyKeyField = z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._:/-]+$/, 'Invalid idempotency key characters').optional()
);

const optionalIsoTimestamp = z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.string().trim().refine((s) => !Number.isNaN(Date.parse(s)), 'Must be a valid ISO timestamp').optional()
);

const idParamSchema = z.object({ id: uuidSchema });
const userIdParamSchema = z.object({ userId: uuidSchema });

// ---------------- Auth ----------------
const registerSupervisorSchema = z.object({
    email: z.string().trim().toLowerCase().pipe(z.email('Please provide a valid email address')),
    password: z.string().min(6, 'Password must be at least 6 characters').max(200),
    fullName: z.string().trim().min(1, 'Full name is required').max(120, 'Full name max 120 characters'),
    phone: z.preprocess(
        (v) => (v === '' || v === null || v === undefined ? null : String(v).trim().slice(0, 30)),
        z.string().nullable().optional()
    )
});

// ---------------- Work ----------------
const workQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    status: z.enum(['draft', 'pending', 'submitted', 'approved', 'rejected', 'paid', 'flagged']).optional(),
    labourer_id: z.string().trim().optional(),
    search: z.string().max(120).optional().transform((v) => sanitizeSearchTerm(v || ''))
});

const workEntryBaseFields = {
    labourer_id: uuidSchema,
    project_id: optionalNullableUuid,
    date: isoDateSchema,
    task_type: z.string().trim().max(150).nullable().optional(),
    meters: optionalNonNegativeNumber,
    work_done: optionalNonNegativeNumber,
    hours: optionalNonNegativeNumber,
    rate_applied: optionalPositiveNumber,
    amount: optionalPositiveNumber,
    location: z.string().trim().max(300).nullable().optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    photo_url: z.string().trim().max(1000).nullable().optional(),
    before_photo_url: z.string().trim().max(1000).nullable().optional(),
    after_photo_url: z.string().trim().max(1000).nullable().optional(),
    idempotency_key: idempotencyKeyField
};

const createWorkEntrySchema = z.object(workEntryBaseFields).refine(
    (d) => (Number(d.work_done ?? d.meters ?? 0) > 0),
    { message: 'Work volume (meters/work_done) must be a positive number', path: ['work_done'] }
);

const bulkCreateWorkEntriesSchema = z.object({
    idempotency_key: idempotencyKeyField,
    entries: z.array(z.object(workEntryBaseFields)).min(1, 'entries array cannot be empty').max(200, 'Bulk upload exceeds limit of 200 entries')
});

const updateWorkEntrySchema = z.object({
    project_id: optionalNullableUuid,
    date: isoDateSchema.optional(),
    task_type: z.string().trim().max(150).nullable().optional(),
    meters: optionalNonNegativeNumber,
    work_done: optionalNonNegativeNumber,
    hours: optionalNonNegativeNumber,
    rate_applied: optionalPositiveNumber,
    amount: optionalPositiveNumber,
    location: z.string().trim().max(300).nullable().optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    editReason: z.string().trim().max(500).optional(),
    expected_updated_at: optionalIsoTimestamp
});

const updateWorkStatusSchema = z.object({
    status: z.enum(['draft', 'pending', 'submitted', 'approved', 'rejected']),
    rejected_reason: z.string().trim().max(500).nullable().optional(),
    expected_updated_at: optionalIsoTimestamp
});

const acknowledgeWorkSchema = z.object({
    status: z.enum(['confirmed', 'disputed']),
    notes: z.string().trim().max(1000).nullable().optional()
});

const smartSplitSchema = z.object({
    labour_ids: z.array(uuidSchema).min(1, 'At least one labourer is required').max(200),
    total_quantity: positiveNumber
});

// ---------------- Labour ----------------
const createLabourUserSchema = z.object({
    email: z.string().trim().toLowerCase().pipe(z.email('Please provide a valid email address')),
    password: z.string().min(6, 'Password must be at least 6 characters').max(200),
    fullName: z.string().trim().min(1, 'Full name is required').max(120),
    phone: z.preprocess(
        (v) => (v === '' || v === null || v === undefined ? null : String(v).trim().slice(0, 30)),
        z.string().nullable().optional()
    )
});

const createLabourerSchema = z.object({
    name: z.string().trim().min(1, 'Labourer name is required').max(150),
    name_hindi: z.string().trim().max(150).nullable().optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    role: z.string().trim().max(80).nullable().optional(),
    trade: z.string().trim().max(80).nullable().optional(),
    daily_rate: optionalNonNegativeNumber,
    rate_per_meter: optionalNonNegativeNumber,
    status: z.enum(['active', 'inactive']).optional(),
    location: z.string().trim().max(300).nullable().optional(),
    user_id: optionalNullableUuid
});

const updateLabourerSchema = z.object({
    name: z.string().trim().min(1).max(150).optional(),
    name_hindi: z.string().trim().max(150).nullable().optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    role: z.string().trim().max(80).nullable().optional(),
    trade: z.string().trim().max(80).nullable().optional(),
    daily_rate: optionalNonNegativeNumber,
    rate_per_meter: optionalNonNegativeNumber,
    status: z.enum(['active', 'inactive']).optional(),
    location: z.string().trim().max(300).nullable().optional()
});

// ---------------- Payments ----------------
const createOrderSchema = z.object({
    amount: positiveNumber,
    labourer_id: uuidSchema,
    idempotency_key: idempotencyKeyField
});

const verifyPaymentSchema = z.object({
    razorpay_order_id: z.string().trim().min(1).max(120),
    razorpay_payment_id: z.string().trim().min(1).max(120),
    razorpay_signature: z.string().trim().min(1).max(256)
});

const createManualPaymentSchema = z.object({
    amount: positiveNumber,
    labourer_id: uuidSchema,
    method: z.enum(['cash', 'bank', 'manual_upi', 'upi']),
    transaction_date: isoDateSchema.optional(),
    idempotency_key: idempotencyKeyField
});

const autoSettleSchema = z.object({
    project_id: optionalNullableUuid,
    global: z.boolean().optional(),
    method: z.enum(['cash', 'bank', 'manual_upi', 'upi']).optional().default('cash'),
    idempotency_key: idempotencyKeyField
});

// ---------------- Projects ----------------
const createProjectSchema = z.object({
    name: z.string().trim().min(1, 'Project name is required').max(200),
    description: z.string().trim().max(2000).nullable().optional(),
    budget: optionalNonNegativeNumber,
    site_location: z.string().trim().max(300).nullable().optional(),
    start_date: isoDateSchema.nullable().optional(),
    end_date: isoDateSchema.nullable().optional(),
    work_type: z.string().trim().max(100).nullable().optional(),
    total_work_target: optionalNonNegativeNumber
});

// ---------------- Reconciliation ----------------
const applyReconciliationSchema = z.object({
    adjustedAmount: nonNegativeNumber,
    trustScore: z.coerce.number().finite().min(0).max(100),
    flag: z.string().trim().max(200).nullable().optional()
});

// ---------------- Users ----------------
const updateUserRoleSchema = z.object({
    role: z.enum(['superadmin', 'supervisor', 'labour'])
});

// ---------------- AI ----------------
const chatRequestSchema = z.object({
    messages: z.array(z.any()).max(100),
    language: z.string().trim().max(10).optional()
});

const translateRequestSchema = z.object({
    text: z.string().max(5000, 'Text exceeds maximum allowed length (5000 characters)'),
    targetLang: z.string().trim().max(10).optional()
});

module.exports = {
    sanitizeSearchTerm,
    uuidSchema,
    isoDateSchema,
    idParamSchema,
    userIdParamSchema,
    registerSupervisorSchema,
    workQuerySchema,
    createWorkEntrySchema,
    bulkCreateWorkEntriesSchema,
    updateWorkEntrySchema,
    updateWorkStatusSchema,
    acknowledgeWorkSchema,
    smartSplitSchema,
    createLabourUserSchema,
    createLabourerSchema,
    updateLabourerSchema,
    createOrderSchema,
    verifyPaymentSchema,
    createManualPaymentSchema,
    autoSettleSchema,
    createProjectSchema,
    applyReconciliationSchema,
    updateUserRoleSchema,
    chatRequestSchema,
    translateRequestSchema
};

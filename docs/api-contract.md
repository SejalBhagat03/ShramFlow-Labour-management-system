# ShramFlow API Contract (Web & Mobile Integration Guide)

This document defines the shared REST contract between **ShramFlow Web (React)**, future **Mobile (React Native / Expo)** apps, and the Express backend. Full endpoint definitions live in [openapi.yaml](./openapi.yaml).

## 1. Base URLs & Versioning
- **Versioned (recommended for mobile / new clients):** `https://<api-host>/api/v1`
- **Legacy alias (existing web client):** `https://<api-host>/api`
- Both prefixes mount the exact same Express router, auth guards, validators, and response envelopes.
- Non-browser clients (`Origin` header omitted, such as React Native `fetch` / `axios`) are permitted by CORS.

## 2. Authentication & Tenant Scoping
- Send `Authorization: Bearer <supabase_access_token>` on every protected request.
- Roles (`supervisor`, `labour`, `admin`, `superadmin`) and `organization_id` are resolved strictly from `public.user_roles` and `public.profiles` — never from client payloads or `user_metadata`.
- `supervisor_id` is always derived from `req.user.id` server-side.
- Only DB-verified `superadmin` callers may scope requests via `x-organization-id`.

## 3. Reliability Headers (Offline Sync & Observability)
| Header | Direction | Purpose |
| --- | --- | --- |
| `Idempotency-Key` | Request | Stable client key (max `128` chars, `[A-Za-z0-9._:/-]`) on `POST /work`, `POST /work/bulk`, `POST /payment/manual`, `POST /payment/create-order`, and `POST /payment/auto-settle`. Retries return the committed row with `200` and `X-Idempotent-Replay: true` without creating duplicates or re-running triggers. |
| `X-Idempotent-Replay` | Response | Set to `true` when the response replays an already-committed idempotent request. |
| `If-Match` | Request | Optional ISO `updated_at` timestamp (quoted or unquoted) for optimistic concurrency on `PUT /work/:id` and `PATCH /work/:id/status`. Returns `409 CONFLICT` with `serverRecord` if stale. |
| `X-Request-Id` | Both | Optional correlation ID echoed in responses, Pino logs, and error bodies. |

## 4. Standard Envelopes

### Error Response
Top-level `error` (string) and `message` (string) are always preserved for backward compatibility:
```json
{
  "error": "Conflict: work entry was modified by another request",
  "message": "Conflict: work entry was modified by another request",
  "code": "CONFLICT",
  "requestId": "9f1c2e78-...",
  "serverRecord": { "id": "...", "meters": 5, "updated_at": "..." }
}
```
Validation errors return `400`, `code: "VALIDATION_ERROR"`, and `details: [{ location, path, message }]`.

### Pagination Response
```json
{
  "data": [],
  "pagination": { "total": 42, "page": 1, "limit": 10, "totalPages": 5 }
}
```

## 5. Rate Limits
- Global IP limiter (pre-auth DoS guard): `600` requests / `15m` per IP.
- Signup IP limiter (`POST /auth/register-supervisor`): `10` requests / `15m` per IP.
- Per-user AI/OCR limiter (post-`protect`, safe behind shared site NAT): `50` requests / `15m` per user.
- Per-user write limiter (post-`protect` on mutating work/payment/labour/project routes): `200` requests / `15m` per user.
- Standard `RateLimit-*` response headers are enabled.

## 6. REST vs. Direct Supabase Boundary (Mobile Parity)
- **Go through Express REST (`/api/v1/*`):** Auth supervisor registration, labourer account creation, work entry CRUD/bulk/undo/status/export/acknowledgments, Razorpay/manual/atomic auto-settle payments, reconciliation, OCR, AI chat/translate, projects, audit, edit history, recycle bin, user management.
- **Direct Supabase client (RLS-scoped):** Session login/refresh (`supabase.auth`), `work-evidence` Storage uploads, `notifications` reads, `daily_logs`, and offline `work_claims` photo sync (subject to RLS).

## 7. AI Module Seam
`POST /api/chat`, `POST /api/translate`, OCR parsing, and reconciliation AI calls all route through the provider-agnostic `server/src/modules/ai/` layer (`aiService` + swappable provider). Changing LLM vendors does not change any client URL or JSON payload.

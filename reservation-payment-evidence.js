"use strict";

const { decimalToMinorUnits } = require("./booking-payment-confirmation");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER = /^[a-z][a-z0-9_-]{0,79}$/;
const REF = /^[A-Za-z0-9._:-]{1,200}$/;
const CURRENCY = /^[A-Z]{3}$/;

function persistedDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return null;
  }
  const day = value.slice(0, 10);
  const calendar = new Date(day + "T00:00:00.000Z");
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== day) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

async function loadVerifiedReservationPaymentEvidence({ db, client: suppliedClient, tenantId, bookingOperationId } = {}) {
  if (!db || typeof db.connect !== "function" ||
      !UUID.test(tenantId || "") || !UUID.test(bookingOperationId || "")) return null;

  const ownsClient = !suppliedClient;
  const client = suppliedClient || await db.connect();
  try {
    if (ownsClient) {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }
    const result = await client.query(`SELECT b.id AS booking_operation_id,b.state AS booking_state,
      b.deposit_amount,b.currency AS booking_currency,b.payment_reference,
      s.id AS payment_session_id,s.provider_system,s.provider_session_ref,
      s.provider_payment_ref,s.amount_minor,s.currency AS session_currency,
      s.status AS session_status,s.created_at AS session_created_at,s.expires_at AS session_expires_at,s.paid_at
      FROM booking_operations b
      JOIN booking_payment_sessions s ON s.tenant_id=b.tenant_id AND s.booking_operation_id=b.id
      WHERE b.tenant_id=$1 AND b.id=$2
      AND b.state IN ('payment_verified','reservation_confirm_pending','confirmed','confirmation_unknown','reconciliation_required','staff_review')
      AND b.payment_reference=s.provider_payment_ref
      AND s.status='succeeded' AND s.provider_payment_ref IS NOT NULL AND s.paid_at IS NOT NULL
      ORDER BY s.paid_at DESC LIMIT 2 FOR SHARE OF b,s`, [tenantId, bookingOperationId]);

    if (result.rowCount !== 1) {
      if (ownsClient) await client.query("COMMIT");
      return null;
    }

    const r = result.rows[0];
    const expected = decimalToMinorUnits(r.deposit_amount);
    const amount = Number(r.amount_minor);
    const paidAtDate = persistedDate(r.paid_at);
    const createdAtDate = persistedDate(r.session_created_at);
    const expiresAtDate = persistedDate(r.session_expires_at);

    if (!paidAtDate || !createdAtDate || !expiresAtDate ||
        paidAtDate.getTime() < createdAtDate.getTime() ||
        paidAtDate.getTime() > expiresAtDate.getTime()) {
      if (ownsClient) await client.query("COMMIT");
      return null;
    }

    const paidAt = paidAtDate.toISOString();
    if (r.booking_operation_id !== bookingOperationId ||
        !["payment_verified", "reservation_confirm_pending", "confirmed", "confirmation_unknown", "reconciliation_required", "staff_review"].includes(r.booking_state) ||
        !UUID.test(r.payment_session_id || "") || !PROVIDER.test(r.provider_system || "") ||
        !REF.test(r.provider_session_ref || "") || !REF.test(r.provider_payment_ref || "") ||
        r.payment_reference !== r.provider_payment_ref || !Number.isSafeInteger(expected) || expected <= 0 ||
        !Number.isSafeInteger(amount) || amount !== expected || !CURRENCY.test(r.booking_currency || "") ||
        r.session_currency !== r.booking_currency || r.session_status !== "succeeded") {
      if (ownsClient) await client.query("COMMIT");
      return null;
    }

    if (ownsClient) await client.query("COMMIT");
    const paymentVerification = {
      source: "booking_payment_session",
      status: "succeeded",
      paymentSessionId: r.payment_session_id,
      providerSystem: r.provider_system,
      providerSessionRef: r.provider_session_ref,
      tenantId,
      bookingOperationId,
      providerPaymentRef: r.provider_payment_ref,
      amountMinor: amount,
      currency: r.session_currency,
      paidAt,
    };
    return {
      paymentSessionId: r.payment_session_id,
      paymentProviderSystem: r.provider_system,
      paymentProviderSessionRef: r.provider_session_ref,
      paymentVerification,
    };
  } catch (error) {
    if (ownsClient) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsClient) client.release();
  }
}

module.exports = { loadVerifiedReservationPaymentEvidence };

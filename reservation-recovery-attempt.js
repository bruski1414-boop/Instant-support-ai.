"use strict";

const crypto = require("node:crypto");
const { decimalToMinorUnits } = require("./booking-payment-confirmation");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_KEY = /^[A-Za-z0-9._:-]{16,128}$/;

function stateForRecovery(state) {
  if (state === "payment_verified") return "not_submitted";
  if (state === "reservation_confirm_pending") return "submitted";
  if (["confirmation_unknown", "reconciliation_required", "staff_review"].includes(state)) return "unknown";
  if (state === "confirmed") return "confirmed";
  return null;
}

function fingerprintBooking(row, tenantId) {
  // Hash a canonical, ordered representation of the persisted booking details.
  // Guest PII is included only as hash input and is never returned in the digest.
  const canonical = JSON.stringify([
    tenantId, row.id, row.idempotency_key, row.provider,
    row.guest_full_name, row.guest_phone,
    row.arrival_date, row.departure_date, row.room_type, row.occupancy,
    row.currency, String(row.total_amount), String(row.deposit_amount),
  ]);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

async function loadPersistedReservationAttempt({ db, client: suppliedClient, tenantId, bookingOperationId } = {}) {
  if (!db || typeof db.connect !== "function" ||
      !UUID.test(tenantId || "") || !UUID.test(bookingOperationId || "")) return null;

  const ownsClient = !suppliedClient;
  const client = suppliedClient || await db.connect();
  try {
    if (ownsClient) {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }
    const result = await client.query(`SELECT id,state,provider,provider_reservation_ref,
      guest_full_name,guest_phone,arrival_date,departure_date,room_type,occupancy,
      currency,total_amount,deposit_amount,payment_reference,idempotency_key
      FROM booking_operations
      WHERE tenant_id=$1 AND id=$2
      FOR SHARE`, [tenantId, bookingOperationId]);

    if (result.rowCount !== 1) {
      if (ownsClient) await client.query("COMMIT");
      return null;
    }

    const row = result.rows[0];
    const recoveryState = stateForRecovery(row.state);
    const depositAmountMinor = decimalToMinorUnits(row.deposit_amount);
    if (row.id !== bookingOperationId || !recoveryState ||
        !SAFE_KEY.test(row.idempotency_key || "") ||
        typeof row.provider !== "string" || !row.provider.trim() ||
        !Number.isSafeInteger(depositAmountMinor) || depositAmountMinor <= 0 ||
        !/^[A-Z]{3}$/.test(row.currency || "")) {
      if (ownsClient) await client.query("COMMIT");
      return null;
    }

    const attempt = {
      tenantId,
      bookingOperationId: row.id,
      state: recoveryState,
      idempotencyKey: row.idempotency_key,
      requestFingerprint: fingerprintBooking(row, tenantId),
      paymentReference: row.payment_reference,
      depositAmountMinor,
      currency: row.currency,
    };
    if (recoveryState === "confirmed") attempt.providerReservationRef = row.provider_reservation_ref;
    if (ownsClient) await client.query("COMMIT");
    return attempt;
  } catch (error) {
    if (ownsClient) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsClient) client.release();
  }
}

module.exports = { loadPersistedReservationAttempt };

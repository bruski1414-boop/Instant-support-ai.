"use strict";

const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHash } = require("node:crypto");
const { Pool } = require("pg");
const {
  ensurePaymentSchema,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  claimBookingFulfilment,
  markStaleBookingFulfilmentForReconciliation,
  listBookingReconciliation,
  listBookingReconciliationHistory,
  resolveBookingReconciliation,
  recordBookingFulfilmentOutcome,
} = require("../payment-persistence");
const { createPaymentWebhookRequestHandler } = require("../payment-webhook");
const {
  createPaymentWebhookSecretVault,
  createPaymentWebhookConnection,
  resolvePaymentWebhookConnection,
  revokePaymentWebhookConnection,
} = require("../payment-connection-vault");

if (process.env.CI !== "true" || process.env.VEYRA_TENANT_TEST_DATABASE !== "true") {
  throw new Error("Refusing to run payment persistence integration tests outside the dedicated CI database.");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "false" ? false : undefined,
});
const tag = randomUUID().replace(/-/g, "").slice(0, 12);
let organizationA;
let organizationB;

function bookingInput(key = "booking_req_" + tag) {
  return {
    guestName: "Integration Guest",
    guestPhone: "+66812345678",
    checkIn: "2027-02-10",
    checkOut: "2027-02-13",
    roomTypeId: "ocean-villa",
    guestCount: 2,
    totalAmountMinor: 300001,
    depositAmountMinor: 150001,
    currency: "THB",
    idempotencyKey: key,
  };
}

function evidence(bookingId, overrides = {}) {
  return {
    signatureVerified: true,
    eventId: "evt_" + tag,
    bookingId,
    paymentId: "pay_" + tag,
    amountMinor: 150001,
    currency: "THB",
    status: "succeeded",
    ...overrides,
  };
}

async function run() {
  await ensurePaymentSchema(pool);
  const a = await pool.query(
    "INSERT INTO organizations(name,slug) VALUES($1,$2) RETURNING id",
    ["Payment Test A " + tag, "payment-test-a-" + tag],
  );
  const b = await pool.query(
    "INSERT INTO organizations(name,slug) VALUES($1,$2) RETURNING id",
    ["Payment Test B " + tag, "payment-test-b-" + tag],
  );
  organizationA = a.rows[0].id;
  organizationB = b.rows[0].id;
  const staffUser = await pool.query(
    "INSERT INTO users(organization_id,email,password_hash,role) VALUES($1,$2,'integration-test-hash','staff') RETURNING id",
    [organizationA, "reconciliation-staff-" + tag + "@example.test"],
  );
  const staffUserId = staffUser.rows[0].id;

  const created = await createBookingIntent(pool, organizationA, bookingInput());
  assert.equal(created.duplicate, false);
  assert.equal(created.state, "awaiting_payment");

  const replay = await createBookingIntent(pool, organizationA, bookingInput());
  assert.equal(replay.duplicate, true);
  assert.equal(replay.id, created.id);

  await assert.rejects(
    () => createBookingIntent(pool, organizationA, { ...bookingInput(), guestName: "Different Guest" }),
    error => error.code === "BOOKING_IDEMPOTENCY_CONFLICT",
  );

  await markBookingPaymentPending(pool, organizationA, created.id);
  const recorded = await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(created.id));
  assert.deepEqual(recorded, { accepted: true, duplicate: false, state: "payment_verified" });

  await pool.query(
    "UPDATE booking_intents SET state='booking_pending' WHERE id=$1 AND organization_id=$2",
    [created.id,organizationA],
  );
  const duplicate = await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(created.id));
  assert.deepEqual(duplicate, { accepted: false, duplicate: true, state: "payment_verified" });

  await assert.rejects(
    () => recordVerifiedDeposit(pool, organizationB, "testpay", evidence(created.id)),
    error => error.code === "BOOKING_NOT_FOUND",
  );

  await assert.rejects(
    () => recordVerifiedDeposit(pool, organizationA, "testpay", evidence(created.id, { paymentId: "different-payment" })),
    error => error.code === "WEBHOOK_EVENT_ID_COLLISION",
  );

  const mismatchBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_mismatch_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, mismatchBooking.id);
  await assert.rejects(
    () => recordVerifiedDeposit(pool, organizationA, "testpay",
      evidence(mismatchBooking.id, { eventId: "evt_mismatch_" + tag, paymentId: "pay_mismatch_" + tag, amountMinor: 150000 })),
    error => error.code === "PAYMENT_AMOUNT_MISMATCH",
  );
  const untouched = await pool.query(
    "SELECT state FROM booking_intents WHERE id=$1 AND organization_id=$2",
    [mismatchBooking.id, organizationA],
  );
  assert.equal(untouched.rows[0].state, "payment_pending");

  const paymentVault = createPaymentWebhookSecretVault(randomBytes(32).toString("base64"));
  const firstConnection = await createPaymentWebhookConnection(pool, paymentVault, {
    organizationId: organizationA,
    provider: "testpay",
    secret: "integration-secret-long-enough",
  });
  const firstTokenHash = createHash("sha256").update(firstConnection.endpointToken).digest("hex");
  const firstStoredConnection = await pool.query(
    "SELECT endpoint_token_sha256,encrypted_secret FROM payment_webhook_connections WHERE organization_id=$1 AND provider=$2",
    [organizationA, "testpay"],
  );
  assert.equal(firstStoredConnection.rowCount, 1);
  assert.equal(firstStoredConnection.rows[0].endpoint_token_sha256, firstTokenHash);
  assert.equal(firstStoredConnection.rows[0].encrypted_secret.includes("integration-secret-long-enough"), false);
  assert.equal(firstStoredConnection.rows[0].endpoint_token_sha256.includes(firstConnection.endpointToken), false);
  assert.deepEqual(
    await resolvePaymentWebhookConnection(pool, paymentVault, firstConnection.endpointToken),
    { organizationId: organizationA, provider: "testpay", secret: "integration-secret-long-enough" },
  );
  const rotatedConnection = await createPaymentWebhookConnection(pool, paymentVault, {
    organizationId: organizationA,
    provider: "testpay",
    secret: "rotated-integration-secret-long-enough",
  });
  assert.equal(await resolvePaymentWebhookConnection(pool, paymentVault, firstConnection.endpointToken), null);
  assert.deepEqual(
    await resolvePaymentWebhookConnection(pool, paymentVault, rotatedConnection.endpointToken),
    { organizationId: organizationA, provider: "testpay", secret: "rotated-integration-secret-long-enough" },
  );

  const webhookBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_webhook_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, webhookBooking.id);
  const endpointToken = rotatedConnection.endpointToken;
  let resolverCalls = 0;
  const webhookHandler = createPaymentWebhookRequestHandler({
    async resolveConnection(token) {
      resolverCalls += 1;
      assert.equal(token, endpointToken);
      return resolvePaymentWebhookConnection(pool, paymentVault, token);
    },
    providerVerifiers: {
      testpay: ({ rawBody }) => {
        assert.equal(rawBody.toString('utf8'), '{"event":"verified"}');
        return evidence(webhookBooking.id, {
          eventId: "evt_handler_" + tag,
          paymentId: "pay_handler_" + tag,
        });
      },
    },
    async recordDeposit(organizationId, provider, verifiedEvidence) {
      return recordVerifiedDeposit(pool, organizationId, provider, verifiedEvidence);
    },
  });
  const webhookResponse = await webhookHandler({
    endpointToken,
    headers: { "x-test-signature": "valid" },
    rawBody: Buffer.from('{"event":"verified"}'),
  });
  assert.equal(webhookResponse.status, 200);
  assert.equal(webhookResponse.body.state, "payment_verified");
  assert.equal(resolverCalls, 1);
  const persistedWebhookBooking = await pool.query(
    "SELECT state FROM booking_intents WHERE id=$1 AND organization_id=$2",
    [webhookBooking.id, organizationA],
  );
  assert.equal(persistedWebhookBooking.rows[0].state, "payment_verified");
  assert.equal(await revokePaymentWebhookConnection(pool, organizationA, "testpay"), true);
  assert.equal(await resolvePaymentWebhookConnection(pool, paymentVault, endpointToken), null);
  assert.equal(await revokePaymentWebhookConnection(pool, organizationA, "testpay"), false);

  const concurrentBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_concurrent_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, concurrentBooking.id);
  const concurrentEvidence = evidence(concurrentBooking.id, {
    eventId: "evt_concurrent_" + tag,
    paymentId: "pay_concurrent_" + tag,
  });
  const concurrentResults = await Promise.all([
    recordVerifiedDeposit(pool, organizationA, "testpay", concurrentEvidence),
    recordVerifiedDeposit(pool, organizationA, "testpay", concurrentEvidence),
  ]);
  assert.equal(concurrentResults.filter(result => result.accepted === true).length, 1);
  assert.equal(concurrentResults.filter(result => result.duplicate === true).length, 1);
  const concurrentRows = await pool.query(
    "SELECT count(*)::int AS count FROM payment_events WHERE organization_id=$1 AND external_event_id=$2",
    [organizationA, concurrentEvidence.eventId],
  );
  assert.equal(concurrentRows.rows[0].count, 1);

  const recoveryBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_recovery_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, recoveryBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(recoveryBooking.id, {
    eventId: "evt_recovery_" + tag,
    paymentId: "pay_recovery_" + tag,
  }));
  const firstClaim = await claimBookingFulfilment(pool, organizationA, recoveryBooking.id);
  assert.equal(firstClaim.claimed, true);
  assert.equal(firstClaim.status, "in_progress");
  assert.equal(firstClaim.attempts, 1);
  const duplicateClaim = await claimBookingFulfilment(pool, organizationA, recoveryBooking.id);
  assert.equal(duplicateClaim.claimed, false);
  assert.equal(duplicateClaim.idempotencyKey, firstClaim.idempotencyKey);
  assert.equal(duplicateClaim.status, "in_progress");
  const uncertain = await recordBookingFulfilmentOutcome(
    pool, organizationA, recoveryBooking.id, firstClaim.idempotencyKey,
    { status: "reconciliation_required", failureCode: "PMS_TIMEOUT" },
  );
  assert.equal(uncertain.status, "reconciliation_required");
  const blockedRetry = await claimBookingFulfilment(pool, organizationA, recoveryBooking.id);
  assert.equal(blockedRetry.claimed, false);
  assert.equal(blockedRetry.status, "reconciliation_required");
  const reconciled = await recordBookingFulfilmentOutcome(
    pool, organizationA, recoveryBooking.id, firstClaim.idempotencyKey,
    { status: "confirmed", pmsBookingId: "PMS-RECOVERED-" + tag },
  );
  assert.equal(reconciled.status, "confirmed");
  const duplicateConfirmation = await recordBookingFulfilmentOutcome(
    pool, organizationA, recoveryBooking.id, firstClaim.idempotencyKey,
    { status: "confirmed", pmsBookingId: "PMS-RECOVERED-" + tag },
  );
  assert.equal(duplicateConfirmation.duplicate, true);
  const recoveredBookingRow = await pool.query(
    "SELECT state FROM booking_intents WHERE id=$1 AND organization_id=$2",
    [recoveryBooking.id, organizationA],
  );
  assert.equal(recoveredBookingRow.rows[0].state, "confirmed");

  const retryBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_retry_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, retryBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(retryBooking.id, {
    eventId: "evt_retry_" + tag,
    paymentId: "pay_retry_" + tag,
  }));
  const retryClaim1 = await claimBookingFulfilment(pool, organizationA, retryBooking.id);
  const definitiveFailure = await recordBookingFulfilmentOutcome(
    pool, organizationA, retryBooking.id, retryClaim1.idempotencyKey,
    { status: "failed", failureCode: "PMS_REJECTED" },
  );
  assert.equal(definitiveFailure.status, "failed");
  const retryClaim2 = await claimBookingFulfilment(pool, organizationA, retryBooking.id);
  assert.equal(retryClaim2.claimed, true);
  assert.equal(retryClaim2.attempts, 2);
  assert.equal(retryClaim2.idempotencyKey, retryClaim1.idempotencyKey);
  const retriedConfirmation = await recordBookingFulfilmentOutcome(
    pool, organizationA, retryBooking.id, retryClaim2.idempotencyKey,
    { status: "confirmed", pmsBookingId: "PMS-RETRY-" + tag },
  );
  assert.equal(retriedConfirmation.status, "confirmed");

  const staleBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_stale_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, staleBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(staleBooking.id, {
    eventId: "evt_stale_" + tag,
    paymentId: "pay_stale_" + tag,
  }));
  const staleClaim = await claimBookingFulfilment(pool, organizationA, staleBooking.id);
  assert.equal(staleClaim.claimed, true);
  await pool.query(
    "UPDATE booking_fulfilment SET last_attempt_at=now()-interval '20 minutes' WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, staleBooking.id],
  );

  const freshBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_fresh_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, freshBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(freshBooking.id, {
    eventId: "evt_fresh_" + tag,
    paymentId: "pay_fresh_" + tag,
  }));
  const freshClaim = await claimBookingFulfilment(pool, organizationA, freshBooking.id);
  assert.equal(freshClaim.claimed, true);

  const otherTenantBooking = await createBookingIntent(
    pool, organizationB, bookingInput("booking_req_other_tenant_" + tag),
  );
  await markBookingPaymentPending(pool, organizationB, otherTenantBooking.id);
  await recordVerifiedDeposit(pool, organizationB, "testpay", evidence(otherTenantBooking.id, {
    eventId: "evt_other_tenant_" + tag,
    paymentId: "pay_other_tenant_" + tag,
  }));
  const otherTenantClaim = await claimBookingFulfilment(pool, organizationB, otherTenantBooking.id);
  assert.equal(otherTenantClaim.claimed, true);
  await pool.query(
    "UPDATE booking_fulfilment SET last_attempt_at=now()-interval '20 minutes' WHERE organization_id=$1 AND booking_id=$2",
    [organizationB, otherTenantBooking.id],
  );

  const swept = await markStaleBookingFulfilmentForReconciliation(pool, organizationA, 900);
  assert.equal(swept.updated, 1);
  assert.deepEqual(swept.bookingIds, [staleBooking.id]);
  const blockedStaleRetry = await claimBookingFulfilment(pool, organizationA, staleBooking.id);
  assert.equal(blockedStaleRetry.claimed, false);
  assert.equal(blockedStaleRetry.status, "reconciliation_required");
  const stillFresh = await pool.query(
    "SELECT status FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, freshBooking.id],
  );
  assert.equal(stillFresh.rows[0].status, "in_progress");
  const otherTenantStillInProgress = await pool.query(
    "SELECT status FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2",
    [organizationB, otherTenantBooking.id],
  );
  assert.equal(otherTenantStillInProgress.rows[0].status, "in_progress");

  const lateProviderConfirmation = await recordBookingFulfilmentOutcome(
    pool, organizationA, staleBooking.id, staleClaim.idempotencyKey,
    { status: "confirmed", pmsBookingId: "PMS-LATE-RECOVERY-" + tag },
  );
  assert.equal(lateProviderConfirmation.status, "confirmed");
  const staleBookingState = await pool.query(
    "SELECT state FROM booking_intents WHERE organization_id=$1 AND id=$2",
    [organizationA, staleBooking.id],
  );
  assert.equal(staleBookingState.rows[0].state, "confirmed");

  const staffNotFoundBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_staff_not_found_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, staffNotFoundBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(staffNotFoundBooking.id, {
    eventId: "evt_staff_not_found_" + tag,
    paymentId: "pay_staff_not_found_" + tag,
  }));
  const firstStaffNotFoundAttempt = await claimBookingFulfilment(pool, organizationA, staffNotFoundBooking.id);
  assert.equal(firstStaffNotFoundAttempt.claimed, true);
  await pool.query(
    "UPDATE booking_fulfilment SET last_attempt_at=now()-interval '20 minutes' WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, staffNotFoundBooking.id],
  );
  const staffNotFoundSweep = await markStaleBookingFulfilmentForReconciliation(pool, organizationA, 900);
  assert.equal(staffNotFoundSweep.updated, 1);
  const queue = await listBookingReconciliation(pool, organizationA, 25);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].booking_id, staffNotFoundBooking.id);
  assert.equal(Object.hasOwn(queue[0], "guest_name"), false);
  assert.equal(Object.hasOwn(queue[0], "guest_phone"), false);
  const notFoundResolution = await resolveBookingReconciliation(
    pool, organizationA, staffUserId, staffNotFoundBooking.id,
    { resolution: "not_found", staffNote: "Checked the PMS directly; no matching reservation exists." },
  );
  assert.deepEqual(notFoundResolution, {
    updated: true,
    status: "failed",
    pmsBookingId: null,
  });
  const notFoundState = await pool.query(
    "SELECT b.state,f.status,f.failure_code FROM booking_intents b JOIN booking_fulfilment f ON f.organization_id=b.organization_id AND f.booking_id=b.id WHERE b.organization_id=$1 AND b.id=$2",
    [organizationA, staffNotFoundBooking.id],
  );
  assert.equal(notFoundState.rows[0].state, "booking_failed");
  assert.equal(notFoundState.rows[0].status, "failed");
  assert.equal(notFoundState.rows[0].failure_code, "STAFF_VERIFIED_NOT_FOUND");

  // A staff-verified not-found result permits a fresh attempt. If that attempt
  // also becomes uncertain, a second audited decision for the same booking
  // must be appendable rather than blocked by a one-event-per-booking key.
  const secondAttempt = await claimBookingFulfilment(pool, organizationA, staffNotFoundBooking.id);
  assert.equal(secondAttempt.claimed, true);
  assert.equal(secondAttempt.attempts, 2);
  // Reuse the same provider idempotency key across recovery attempts so a
  // delayed first response cannot cause a duplicate PMS reservation.
  assert.equal(secondAttempt.idempotencyKey, firstStaffNotFoundAttempt.idempotencyKey);
  await pool.query(
    "UPDATE booking_fulfilment SET last_attempt_at=now()-interval '20 minutes' WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, staffNotFoundBooking.id],
  );
  const secondAttemptSweep = await markStaleBookingFulfilmentForReconciliation(pool, organizationA, 900);
  assert.equal(secondAttemptSweep.updated, 1);
  const secondNotFoundResolution = await resolveBookingReconciliation(
    pool, organizationA, staffUserId, staffNotFoundBooking.id,
    { resolution: "not_found", staffNote: "Second attempt checked directly; no reservation was present." },
  );
  assert.equal(secondNotFoundResolution.status, "failed");

  // A provider may return an authoritative success after staff checked the PMS
  // and recorded "not found". The stable idempotency key ties that late result
  // to the original reservation request, so it must restore confirmed state.
  const lateAfterStaffNotFound = await recordBookingFulfilmentOutcome(
    pool, organizationA, staffNotFoundBooking.id, firstStaffNotFoundAttempt.idempotencyKey,
    { status: "confirmed", pmsBookingId: "PMS-LATE-AFTER-STAFF-CHECK-" + tag },
  );
  assert.equal(lateAfterStaffNotFound.status, "confirmed");
  const lateAfterStaffNotFoundState = await pool.query(
    "SELECT b.state,f.status,f.pms_booking_id FROM booking_intents b JOIN booking_fulfilment f ON f.organization_id=b.organization_id AND f.booking_id=b.id WHERE b.organization_id=$1 AND b.id=$2",
    [organizationA, staffNotFoundBooking.id],
  );
  assert.equal(lateAfterStaffNotFoundState.rows[0].state, "confirmed");
  assert.equal(lateAfterStaffNotFoundState.rows[0].status, "confirmed");
  assert.equal(lateAfterStaffNotFoundState.rows[0].pms_booking_id, "PMS-LATE-AFTER-STAFF-CHECK-" + tag);

  // The exception is deliberately narrow: an ordinary definitive PMS failure
  // must not be overwritten by a later, unrelated confirmation.
  const definitiveFailureBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_definitive_failure_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, definitiveFailureBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(definitiveFailureBooking.id, {
    eventId: "evt_definitive_failure_" + tag,
    paymentId: "pay_definitive_failure_" + tag,
  }));
  const definitiveFailureAttempt = await claimBookingFulfilment(pool, organizationA, definitiveFailureBooking.id);
  const definitiveFailureOutcome = await recordBookingFulfilmentOutcome(
    pool, organizationA, definitiveFailureBooking.id, definitiveFailureAttempt.idempotencyKey,
    { status: "failed", failureCode: "PMS_REJECTED" },
  );
  assert.equal(definitiveFailureOutcome.status, "failed");
  await assert.rejects(
    recordBookingFulfilmentOutcome(
      pool, organizationA, definitiveFailureBooking.id, definitiveFailureAttempt.idempotencyKey,
      { status: "confirmed", pmsBookingId: "PMS-UNRELATED-LATE-" + tag },
    ),
    error => error.code === "BOOKING_ATTEMPT_NOT_ACTIVE",
  );

  const staffConfirmedBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_staff_confirmed_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, staffConfirmedBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(staffConfirmedBooking.id, {
    eventId: "evt_staff_confirmed_" + tag,
    paymentId: "pay_staff_confirmed_" + tag,
  }));
  await claimBookingFulfilment(pool, organizationA, staffConfirmedBooking.id);
  await pool.query(
    "UPDATE booking_fulfilment SET last_attempt_at=now()-interval '20 minutes' WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, staffConfirmedBooking.id],
  );
  const staffConfirmedSweep = await markStaleBookingFulfilmentForReconciliation(pool, organizationA, 900);
  assert.equal(staffConfirmedSweep.updated, 1);
  // Two staff members may open the same queue item at once. The row locks
  // must permit exactly one decision and reject the competing stale decision.
  const concurrentResolutions = await Promise.allSettled([
    resolveBookingReconciliation(
      pool, organizationA, staffUserId, staffConfirmedBooking.id,
      { resolution: "confirmed", pmsBookingId: "PMS-STAFF-VERIFIED-" + tag, staffNote: "Verified matching reservation in the PMS." },
    ),
    resolveBookingReconciliation(
      pool, organizationA, staffUserId, staffConfirmedBooking.id,
      { resolution: "confirmed", pmsBookingId: "PMS-STAFF-OTHER-" + tag, staffNote: "Second staff member checked the PMS." },
    ),
  ]);
  const successfulResolutions = concurrentResolutions.filter(result => result.status === "fulfilled");
  const rejectedResolutions = concurrentResolutions.filter(result => result.status === "rejected");
  assert.equal(successfulResolutions.length, 1);
  assert.equal(rejectedResolutions.length, 1);
  assert.equal(successfulResolutions[0].value.status, "confirmed");
  assert.match(successfulResolutions[0].value.pmsBookingId, /^PMS-STAFF-(?:VERIFIED|OTHER)-/);
  assert.equal(rejectedResolutions[0].reason.code, "BOOKING_RECONCILIATION_CONFLICT");
  const reconciliationEvents = await pool.query(
    "SELECT resolution,staff_note,actor_user_id FROM booking_reconciliation_events WHERE organization_id=$1 AND booking_id IN ($2,$3) ORDER BY resolution",
    [organizationA, staffNotFoundBooking.id, staffConfirmedBooking.id],
  );
  assert.equal(reconciliationEvents.rowCount, 3);
  assert.ok(reconciliationEvents.rows.every(row => row.actor_user_id === staffUserId && row.staff_note.length >= 5));
  const auditEvents = await pool.query(
    "SELECT action FROM audit_logs WHERE organization_id=$1 AND target_type='booking_fulfilment' AND target_id IN ($2,$3)",
    [organizationA, staffNotFoundBooking.id, staffConfirmedBooking.id],
  );
  assert.equal(auditEvents.rowCount, 3);

  // A staff account deactivated while a reconciliation decision is waiting
  // for its row lock must not be allowed to commit that decision.
  const deactivationStaff = await pool.query(
    "INSERT INTO users(organization_id,email,password_hash,role) VALUES($1,$2,'integration-test-hash','staff') RETURNING id",
    [organizationA, "deactivation-staff-" + tag + "@example.test"],
  );
  const deactivationBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_deactivation_race_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, deactivationBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(deactivationBooking.id, {
    eventId: "evt_deactivation_race_" + tag,
    paymentId: "pay_deactivation_race_" + tag,
  }));
  await claimBookingFulfilment(pool, organizationA, deactivationBooking.id);
  await pool.query(
    "UPDATE booking_fulfilment SET last_attempt_at=now()-interval '20 minutes' WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, deactivationBooking.id],
  );
  await markStaleBookingFulfilmentForReconciliation(pool, organizationA, 900);
  const deactivationLock = await pool.connect();
  let blockedResolution;
  try {
    await deactivationLock.query("BEGIN");
    await deactivationLock.query("UPDATE users SET active=false WHERE id=$1", [deactivationStaff.rows[0].id]);
    blockedResolution = resolveBookingReconciliation(
      pool, organizationA, deactivationStaff.rows[0].id, deactivationBooking.id,
      { resolution: "not_found", staffNote: "Checked the PMS after access was revoked." },
    );
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const activity = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT id FROM users WHERE id=$1 AND organization_id=$2 AND active=true FOR SHARE%'",
      );
      if (activity.rowCount) { waiting = true; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(waiting, true, "reconciliation should wait for the concurrent staff deactivation");
    await deactivationLock.query("COMMIT");
    await assert.rejects(
      blockedResolution,
      error => error.code === "BOOKING_RECONCILIATION_FORBIDDEN",
    );
  } catch (error) {
    await deactivationLock.query("ROLLBACK").catch(() => {});
    if (blockedResolution) await blockedResolution.catch(() => {});
    throw error;
  } finally {
    deactivationLock.release();
  }
  const deactivationState = await pool.query(
    "SELECT b.state,f.status FROM booking_intents b JOIN booking_fulfilment f ON f.organization_id=b.organization_id AND f.booking_id=b.id WHERE b.organization_id=$1 AND b.id=$2",
    [organizationA, deactivationBooking.id],
  );
  assert.equal(deactivationState.rows[0].state, "booking_pending");
  assert.equal(deactivationState.rows[0].status, "reconciliation_required");
  const deactivationHistory = await pool.query(
    "SELECT count(*)::int AS count FROM booking_reconciliation_events WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, deactivationBooking.id],
  );
  assert.equal(deactivationHistory.rows[0].count, 0);

  await pool.query("DELETE FROM users WHERE id=$1", [staffUserId]);
  const preservedHistory = await pool.query(
    "SELECT actor_user_id,staff_note FROM booking_reconciliation_events WHERE organization_id=$1 AND booking_id IN ($2,$3)",
    [organizationA, staffNotFoundBooking.id, staffConfirmedBooking.id],
  );
  assert.equal(preservedHistory.rowCount, 3);
  assert.ok(preservedHistory.rows.every(row => row.actor_user_id === null && row.staff_note.length >= 5));
  const history = await listBookingReconciliationHistory(pool, organizationA, 20);
  assert.equal(history.length, 3);
  assert.equal(history.filter(row => row.booking_id === staffNotFoundBooking.id && row.resolution === "not_found").length, 2);
  assert.ok(history.every(row => row.verified_by === "Former staff account"));
  assert.ok(history.every(row => row.staff_note.length >= 5));
  assert.ok(history.some(row => row.resolution === "confirmed" && row.pms_booking_id === "PMS-STAFF-VERIFIED-" + tag));
  assert.ok(history.some(row => row.resolution === "not_found" && row.pms_booking_id === null));

  const savedEvents = await pool.query(
    "SELECT count(*)::int AS count FROM payment_events WHERE organization_id=$1",
    [organizationA],
  );
  // Includes the additional deposit event for the late-confirmation rejection fixture.
  assert.equal(savedEvents.rows[0].count, 11);
}

run()
  .then(() => process.stdout.write("Payment persistence PostgreSQL integration tests passed.\n"))
  .catch(error => {
    process.stderr.write((error.stack || error.message) + "\n");
    process.exitCode = 1;
  })
  .finally(async () => {
    if (organizationA) await pool.query("DELETE FROM organizations WHERE id=$1", [organizationA]).catch(() => {});
    if (organizationB) await pool.query("DELETE FROM organizations WHERE id=$1", [organizationB]).catch(() => {});
    await pool.end();
  });

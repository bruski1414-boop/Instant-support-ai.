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
  recordBookingFulfilmentOutcome,
  resolveBookingReconciliation,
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

  const owner = await pool.query(
    "INSERT INTO users(organization_id,email,password_hash,role) VALUES($1,$2,'test-hash','owner') RETURNING id",
    [organizationA, "owner-" + tag + "@example.test"],
  );
  const staff = await pool.query(
    "INSERT INTO users(organization_id,email,password_hash,role) VALUES($1,$2,'test-hash','staff') RETURNING id",
    [organizationA, "staff-" + tag + "@example.test"],
  );
  const otherTenantOwner = await pool.query(
    "INSERT INTO users(organization_id,email,password_hash,role) VALUES($1,$2,'test-hash','owner') RETURNING id",
    [organizationB, "owner-b-" + tag + "@example.test"],
  );


  const created = await createBookingIntent(pool, organizationA, bookingInput());
  assert.equal(created.duplicate, false);
  assert.equal(created.state, "awaiting_payment");

  const replay = await createBookingIntent(pool, organizationA, bookingInput());
  assert.equal(replay.duplicate, true);
  assert.equal(replay.id, created.id);

  await assert.rejects(
    () => pool.query(
      "UPDATE booking_intents SET deposit_amount_minor=$1 WHERE id=$2 AND organization_id=$3",
      [150000, created.id, organizationA],
    ),
    error => error.code === "23514",
  );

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

  const reusedPaymentReferenceBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_reused_payment_ref_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, reusedPaymentReferenceBooking.id);
  await assert.rejects(
    () => recordVerifiedDeposit(
      pool, organizationA, "testpay",
      evidence(reusedPaymentReferenceBooking.id, {
        eventId: "evt_reused_payment_ref_" + tag,
        paymentId: "pay_" + tag,
      }),
    ),
    error => error.code === "PAYMENT_REFERENCE_ALREADY_USED" && error.status === 409,
  );
  const reusedReferenceBookingState = await pool.query(
    "SELECT state FROM booking_intents WHERE id=$1 AND organization_id=$2",
    [reusedPaymentReferenceBooking.id, organizationA],
  );
  assert.equal(reusedReferenceBookingState.rows[0].state, "payment_pending");
  const reusedReferenceEvent = await pool.query(
    "SELECT 1 FROM payment_events WHERE organization_id=$1 AND provider=$2 AND external_event_id=$3",
    [organizationA, "testpay", "evt_reused_payment_ref_" + tag],
  );
  assert.equal(reusedReferenceEvent.rowCount, 0);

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
  await assert.rejects(
    () => recordBookingFulfilmentOutcome(
      pool, organizationA, recoveryBooking.id, firstClaim.idempotencyKey,
      { status: "confirmed", pmsBookingId: "PMS-RECOVERED-" + tag },
    ),
    error => error.code === "BOOKING_ATTEMPT_NOT_ACTIVE" && error.status === 409,
  );
  const reconciled = await resolveBookingReconciliation(
    pool, organizationA, recoveryBooking.id, firstClaim.idempotencyKey,
    {
      status: "confirmed",
      pmsBookingId: "PMS-RECOVERED-" + tag,
      evidenceReference: "recovery-audit-" + tag,
      note: "Owner verified the booking directly in the hotel PMS.",
    },
    owner.rows[0].id,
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

  const cancelledBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_cancelled_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, cancelledBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(cancelledBooking.id, {
    eventId: "evt_cancelled_" + tag,
    paymentId: "pay_cancelled_" + tag,
  }));
  const cancelledClaim = await claimBookingFulfilment(pool, organizationA, cancelledBooking.id);
  await pool.query(
    "UPDATE booking_intents SET state='cancelled' WHERE id=$1 AND organization_id=$2",
    [cancelledBooking.id, organizationA],
  );
  await assert.rejects(
    () => recordBookingFulfilmentOutcome(
      pool, organizationA, cancelledBooking.id, cancelledClaim.idempotencyKey,
      { status: "confirmed", pmsBookingId: "PMS-STALE-" + tag },
    ),
    error => error.code === "BOOKING_STATE_MISMATCH" && error.status === 409,
  );
  const staleOutcome = await pool.query(
    "SELECT status FROM booking_fulfilment WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, cancelledBooking.id],
  );
  assert.equal(staleOutcome.rows[0].status, "in_progress");

  const savedEvents = await pool.query(
    "SELECT count(*)::int AS count FROM payment_events WHERE organization_id=$1",
    [organizationA],
  );
  assert.equal(savedEvents.rows[0].count, 6);
  const reconciliationBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_manual_reconcile_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, reconciliationBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(reconciliationBooking.id, {
    eventId: "evt_manual_reconcile_" + tag,
    paymentId: "pay_manual_reconcile_" + tag,
  }));
  const reconciliationClaim = await claimBookingFulfilment(pool, organizationA, reconciliationBooking.id);
  await recordBookingFulfilmentOutcome(
    pool, organizationA, reconciliationBooking.id, reconciliationClaim.idempotencyKey,
    { status: "reconciliation_required", failureCode: "PMS_TIMEOUT" },
  );
  const resolution = {
    status: "confirmed",
    pmsBookingId: "PMS-MANUAL-" + tag,
    evidenceReference: "hotel-pms-audit-" + tag,
    note: "Owner checked the reservation directly in the hotel PMS.",
  };

  await assert.rejects(
    () => pool.query(
      "INSERT INTO booking_reconciliation_audit(organization_id,booking_id,actor_user_id,outcome,evidence_reference,note) VALUES($1,$2,$3,'confirmed',$4,$5)",
      [organizationA, reconciliationBooking.id, otherTenantOwner.rows[0].id,
        "foreign-tenant-evidence-" + tag, "This actor belongs to another hotel."],
    ),
    error => error.code === "23503",
  );
  await assert.rejects(
    () => resolveBookingReconciliation(
      pool, organizationA, reconciliationBooking.id, reconciliationClaim.idempotencyKey,
      resolution, staff.rows[0].id,
    ),
    error => error.code === "RECONCILIATION_FORBIDDEN" && error.status === 403,
  );
  await assert.rejects(
    () => resolveBookingReconciliation(
      pool, organizationA, reconciliationBooking.id, reconciliationClaim.idempotencyKey,
      resolution, otherTenantOwner.rows[0].id,
    ),
    error => error.code === "RECONCILIATION_FORBIDDEN" && error.status === 403,
  );
  const resolved = await resolveBookingReconciliation(
    pool, organizationA, reconciliationBooking.id, reconciliationClaim.idempotencyKey,
    resolution, owner.rows[0].id,
  );
  assert.deepEqual(resolved, {
    updated: true, status: "confirmed", pmsBookingId: resolution.pmsBookingId,
  });
  const audit = await pool.query(
    "SELECT action,actor_user_id,target_id FROM audit_logs WHERE organization_id=$1 AND target_id=$2",
    [organizationA, reconciliationBooking.id],
  );
  assert.equal(audit.rowCount, 1);
  assert.equal(audit.rows[0].action, "booking.reconciliation_confirmed");
  assert.equal(audit.rows[0].actor_user_id, owner.rows[0].id);
  const evidenceAudit = await pool.query(
    "SELECT outcome,evidence_reference,note,pms_booking_id FROM booking_reconciliation_audit WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, reconciliationBooking.id],
  );
  assert.equal(evidenceAudit.rowCount, 1);
  assert.equal(evidenceAudit.rows[0].outcome, "confirmed");
  assert.equal(evidenceAudit.rows[0].evidence_reference, resolution.evidenceReference);
  assert.equal(evidenceAudit.rows[0].note, resolution.note);
  assert.equal(evidenceAudit.rows[0].pms_booking_id, resolution.pmsBookingId);

  const failedReconciliationBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_manual_failure_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, failedReconciliationBooking.id);
  await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(failedReconciliationBooking.id, {
    eventId: "evt_manual_failure_" + tag,
    paymentId: "pay_manual_failure_" + tag,
  }));
  const failedReconciliationClaim = await claimBookingFulfilment(pool, organizationA, failedReconciliationBooking.id);
  await recordBookingFulfilmentOutcome(
    pool, organizationA, failedReconciliationBooking.id, failedReconciliationClaim.idempotencyKey,
    { status: "reconciliation_required", failureCode: "PMS_TIMEOUT" },
  );
  const failedResolution = await resolveBookingReconciliation(
    pool, organizationA, failedReconciliationBooking.id, failedReconciliationClaim.idempotencyKey,
    {
      status: "failed",
      failureCode: "PMS_RESERVATION_ABSENT",
      evidenceReference: "hotel-pms-absence-" + tag,
      note: "Owner checked the hotel PMS and confirmed no reservation exists.",
    },
    owner.rows[0].id,
  );
  assert.deepEqual(failedResolution, {
    updated: true, status: "failed", pmsBookingId: null,
  });
  const failedBookingState = await pool.query(
    "SELECT b.state,f.status,f.failure_code FROM booking_intents b JOIN booking_fulfilment f ON f.booking_id=b.id AND f.organization_id=b.organization_id WHERE b.id=$1 AND b.organization_id=$2",
    [failedReconciliationBooking.id, organizationA],
  );
  assert.deepEqual(failedBookingState.rows[0], {
    state: "booking_failed",
    status: "failed",
    failure_code: "PMS_RESERVATION_ABSENT",
  });
  const failedAudit = await pool.query(
    "SELECT outcome,evidence_reference,note,pms_booking_id FROM booking_reconciliation_audit WHERE organization_id=$1 AND booking_id=$2",
    [organizationA, failedReconciliationBooking.id],
  );
  assert.equal(failedAudit.rowCount, 1);
  assert.equal(failedAudit.rows[0].outcome, "failed");
  assert.equal(failedAudit.rows[0].evidence_reference, "hotel-pms-absence-" + tag);
  assert.equal(failedAudit.rows[0].pms_booking_id, null);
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

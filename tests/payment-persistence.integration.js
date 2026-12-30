"use strict";

const assert = require("node:assert/strict");
const { randomUUID, randomBytes, createHash } = require("node:crypto");
const { Pool } = require("pg");
const {
  ensurePaymentSchema,
  createBookingIntent,
  markBookingPaymentPending,
  recordVerifiedDeposit,
  recordVerifiedRefund,
  getPaymentReconciliation,
  claimBookingFulfilment,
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
    occurredAt: "2026-12-30T10:00:00Z",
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
  const reconciliation = await getPaymentReconciliation(pool, organizationA, created.id);
  assert.equal(reconciliation.bookingState, "payment_verified");
  assert.equal(reconciliation.totalAmountMinor, 300001);
  assert.equal(reconciliation.depositAmountMinor, 150001);
  assert.equal(reconciliation.verifiedDepositMinor, 150001);
  assert.equal(reconciliation.balanceDueMinor, 150000);
  assert.equal(reconciliation.depositStatus, "verified");
  assert.equal(reconciliation.payoutStatus, "not_tracked");
  assert.equal(reconciliation.refundsStatus, "not_recorded");
  assert.equal(reconciliation.events.length, 1);
  assert.equal(reconciliation.events[0].eventId, "evt_" + tag);
  assert.equal(reconciliation.events[0].occurredAt, "2026-12-30T10:00:00.000Z");
  assert.equal(reconciliation.events[0].evidenceStatus, "provider_timestamped");
  assert.equal(await getPaymentReconciliation(pool, organizationB, created.id), null);
  const refundEvidence = {
    signatureVerified:true,
    eventId:"evt_refund_" + tag,
    refundId:"re_" + tag,
    paymentId:"pay_" + tag,
    bookingId:created.id,
    amountMinor:50000,
    currency:"THB",
    status:"succeeded",
    occurredAt:"2026-12-30T11:00:00Z",
  };
  assert.deepEqual(
    await recordVerifiedRefund(pool,organizationA,"testpay",refundEvidence),
    { accepted:true,duplicate:false },
  );
  assert.deepEqual(
    await recordVerifiedRefund(pool,organizationA,"testpay",refundEvidence),
    { accepted:false,duplicate:true },
  );
  // A provider may redeliver the same financial refund under a new webhook
  // delivery ID. The stable refund ID and identical financial details remain idempotent.
  assert.deepEqual(
    await recordVerifiedRefund(pool,organizationA,"testpay",{
      ...refundEvidence,eventId:"evt_refund_retry_delivery_" + tag,
    }),
    { accepted:false,duplicate:true },
  );
  const afterRefund = await getPaymentReconciliation(pool,organizationA,created.id);
  assert.equal(afterRefund.refunds.length,1);
  assert.equal(afterRefund.refundedMinor,50000);
  assert.equal(afterRefund.netPaidMinor,100001);
  assert.equal(afterRefund.balanceDueMinor,200000);
  assert.equal(afterRefund.refundsStatus,"recorded");
  await assert.rejects(
    () => recordVerifiedRefund(pool,organizationA,"testpay",{
      ...refundEvidence,eventId:"evt_refund_over_" + tag,refundId:"re_over_" + tag,amountMinor:100002,
    }),
    error => error.code === "REFUND_EXCEEDS_ORIGINAL_PAYMENT",
  );
  const concurrentRefunds = await Promise.allSettled([
    recordVerifiedRefund(pool,organizationA,"testpay",{
      ...refundEvidence,eventId:"evt_refund_race_a_" + tag,refundId:"re_race_a_" + tag,amountMinor:60000,
    }),
    recordVerifiedRefund(pool,organizationA,"testpay",{
      ...refundEvidence,eventId:"evt_refund_race_b_" + tag,refundId:"re_race_b_" + tag,amountMinor:60000,
    }),
  ]);
  assert.equal(concurrentRefunds.filter(result => result.status === "fulfilled" && result.value.accepted).length,1);
  assert.equal(concurrentRefunds.filter(result => result.status === "rejected" &&
    result.reason.code === "REFUND_EXCEEDS_ORIGINAL_PAYMENT").length,1);
  const concurrentRefundReconciliation = await getPaymentReconciliation(pool,organizationA,created.id);
  assert.equal(concurrentRefundReconciliation.refundedMinor,110000);
  assert.equal(concurrentRefundReconciliation.netPaidMinor,40001);
  await assert.rejects(
    () => recordVerifiedRefund(pool,organizationB,"testpay",refundEvidence),
    error => error.code === "ORIGINAL_PAYMENT_NOT_FOUND",
  );
  await assert.rejects(
    () => recordVerifiedRefund(pool,organizationA,"testpay",{
      ...refundEvidence,eventId:"evt_refund_currency_" + tag,refundId:"re_currency_" + tag,currency:"USD",
    }),
    error => error.code === "REFUND_CURRENCY_MISMATCH",
  );
  const legacyBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_legacy_" + tag),
  );
  await pool.query(
    "UPDATE booking_intents SET state='payment_verified' WHERE id=$1 AND organization_id=$2",
    [legacyBooking.id, organizationA],
  );
  await pool.query(
    `INSERT INTO payment_events
      (organization_id,booking_id,provider,external_event_id,payment_id,amount_minor,currency,payload_sha256)
     VALUES ($1,$2,'testpay',$3,$4,150001,'THB',$5)`,
    [organizationA, legacyBooking.id, "evt_legacy_" + tag, "pay_legacy_" + tag, "a".repeat(64)],
  );
  const legacyReconciliation = await getPaymentReconciliation(pool, organizationA, legacyBooking.id);
  assert.equal(legacyReconciliation.verifiedDepositMinor, 0);
  assert.equal(legacyReconciliation.depositStatus, "historical_unverified");
  assert.equal(legacyReconciliation.events[0].occurredAt, null);
  assert.equal(legacyReconciliation.events[0].evidenceStatus, "historical_unverified");
  assert.equal(legacyReconciliation.balanceDueMinor, 300001);
  await assert.rejects(
    () => pool.query(
      `INSERT INTO payment_refund_events
        (organization_id,booking_id,provider,external_event_id,refund_id,payment_id,
         amount_minor,currency,payload_sha256,provider_occurred_at)
       VALUES ($1,$2,'testpay',$3,$4,$5,1,'THB',$6,'2026-12-30T12:00:00Z')`,
      [organizationA,legacyBooking.id,"evt_wrong_booking_"+tag,"re_wrong_booking_"+tag,
       "pay_"+tag,"b".repeat(64)],
    ),
    error => error.code === "23503",
  );



  await pool.query(
    "UPDATE booking_intents SET state='booking_pending' WHERE id=$1 AND organization_id=$2",
    [created.id,organizationA],
  );
  const duplicate = await recordVerifiedDeposit(pool, organizationA, "testpay", evidence(created.id));
  assert.deepEqual(duplicate, { accepted: false, duplicate: true, state: "booking_pending" });

  await assert.rejects(
    () => recordVerifiedDeposit(pool, organizationB, "testpay", evidence(created.id)),
    error => error.code === "BOOKING_NOT_FOUND",
  );

  await assert.rejects(
    () => recordVerifiedDeposit(pool, organizationA, "testpay", evidence(created.id, { paymentId: "different-payment" })),
    error => error.code === "WEBHOOK_EVENT_ID_COLLISION",
  );

  const invalidTimestampBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_badtime_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, invalidTimestampBooking.id);
  await assert.rejects(
    () => recordVerifiedDeposit(pool, organizationA, "testpay", evidence(invalidTimestampBooking.id, {
      eventId: "evt_badtime_" + tag,
      paymentId: "pay_badtime_" + tag,
      occurredAt: "2026-02-30T10:00:00Z",
    })),
    error => error.code === "INVALID_VERIFIED_PAYMENT_EVENT",
  );
  const invalidTimestampState = await pool.query(
    "SELECT state FROM booking_intents WHERE id=$1 AND organization_id=$2",
    [invalidTimestampBooking.id, organizationA],
  );
  assert.equal(invalidTimestampState.rows[0].state, "payment_pending");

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

  const reusedReferenceBooking = await createBookingIntent(
    pool, organizationA, bookingInput("booking_req_reusedref_" + tag),
  );
  await markBookingPaymentPending(pool, organizationA, reusedReferenceBooking.id);
  await assert.rejects(
    () => recordVerifiedDeposit(pool, organizationA, "testpay", evidence(reusedReferenceBooking.id, {
      eventId: "evt_reusedref_" + tag,
      paymentId: "pay_" + tag,
    })),
    error => error.code === "PAYMENT_REFERENCE_ALREADY_USED",
  );
  const reusedReferenceState = await pool.query(
    "SELECT state FROM booking_intents WHERE id=$1 AND organization_id=$2",
    [reusedReferenceBooking.id, organizationA],
  );
  assert.equal(reusedReferenceState.rows[0].state, "payment_pending");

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

  const savedEvents = await pool.query(
    "SELECT count(*)::int AS count FROM payment_events WHERE organization_id=$1",
    [organizationA],
  );
  assert.equal(savedEvents.rows[0].count, 6);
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

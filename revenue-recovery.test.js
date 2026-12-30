"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRecoveryOpportunity, transitionRecoveryOpportunity } = require("./revenue-recovery");

function sample(overrides = {}) {
  return {
    id: "opp-001", tenantId: "hotel-a", title: "Review unanswered dining enquiries",
    evidence: "Seven guest enquiries had no recorded follow-up in the selected period.",
    ownerUserId: "staff-12", dueDate: "2027-01-05", createdAt: "2026-12-30T12:00:00Z",
    estimatedImpactMinor: 250000, currency: "EUR", ...overrides
  };
}
test("creates a bounded, explicitly estimated opportunity", () => {
  const o = createRecoveryOpportunity(sample());
  assert.equal(o.status, "identified");
  assert.equal(o.estimatedImpactMinor, 250000);
  assert.equal(o.verifiedRevenueMinor, null);
});
test("rejects invalid dates, currency and amounts", () => {
  assert.throws(() => createRecoveryOpportunity(sample({ dueDate: "2027-02-30" })), /real/);
  assert.throws(() => createRecoveryOpportunity(sample({ currency: "EURO" })), /ISO/);
  assert.throws(() => createRecoveryOpportunity(sample({ estimatedImpactMinor: -1 })), /non-negative/);
});
test("requires manager approval before work begins", () => {
  const o = createRecoveryOpportunity(sample());
  assert.throws(() => transitionRecoveryOpportunity(o, { status: "in_progress", actorUserId: "staff-12" }), /Invalid/);
});
test("enforces owner or manager permission", () => {
  const o = createRecoveryOpportunity(sample());
  assert.throws(() => transitionRecoveryOpportunity(o, { status: "approved", actorUserId: "other" }), /assigned owner/);
  assert.equal(transitionRecoveryOpportunity(o, { status: "approved", actorUserId: "manager", actorCanManage: true }).status, "approved");
});
test("requires finance/PMS evidence before revenue is marked verified", () => {
  let o = createRecoveryOpportunity(sample());
  o = transitionRecoveryOpportunity(o, { status: "approved", actorUserId: "staff-12" });
  o = transitionRecoveryOpportunity(o, { status: "in_progress", actorUserId: "staff-12" });
  o = transitionRecoveryOpportunity(o, { status: "awaiting_verification", actorUserId: "staff-12" });
  assert.throws(() => transitionRecoveryOpportunity(o, { status: "verified", actorUserId: "staff-12", verifiedRevenueMinor: 10000, currency: "EUR" }), /verification source/);
  const verified = transitionRecoveryOpportunity(o, {
    status: "verified", actorUserId: "staff-12", verifiedRevenueMinor: 12500,
    currency: "EUR", verificationSource: "Reconciled PMS revenue report",
    verifiedAt: "2026-12-30T13:00:00Z"
  });
  assert.equal(verified.verifiedRevenueMinor, 12500);
  assert.equal(verified.estimatedImpactMinor, 250000);
});
test("prevents currency mismatch and edits to terminal opportunities", () => {
  let o = createRecoveryOpportunity(sample());
  o = transitionRecoveryOpportunity(o, { status: "approved", actorUserId: "staff-12" });
  o = transitionRecoveryOpportunity(o, { status: "in_progress", actorUserId: "staff-12" });
  o = transitionRecoveryOpportunity(o, { status: "awaiting_verification", actorUserId: "staff-12" });
  assert.throws(() => transitionRecoveryOpportunity(o, {
    status: "verified", actorUserId: "staff-12", verifiedRevenueMinor: 1200,
    currency: "USD", verificationSource: "PMS monthly report",
    verifiedAt: "2026-12-30T13:00:00Z"
  }), /currency/);
});
test("does not permit verification fields on non-verification transitions", () => {
  const o = createRecoveryOpportunity(sample());
  assert.throws(() => transitionRecoveryOpportunity(o, {
    status: "approved", actorUserId: "staff-12", verifiedRevenueMinor: 100
  }), /only when marking/);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { aggregateOperationalEvidence } = require("../roi-operational-metrics");

const base = {
  organizationId: "hotel-northstar-demo",
  windowStart: "2027-01-01T00:00:00Z",
  windowEnd: "2027-02-01T00:00:00Z"
};
const staff = {
  organizationId: base.organizationId,
  observationId: "obs-001",
  workflowReference: "workflow-opaque-001",
  occurredAt: "2027-01-10T12:00:00Z",
  baselineMinutes: 18,
  observedMinutes: 11,
  measuredBy: "hotel-manager-demo",
  sourceReference: "synthetic-timesheet-row-001",
  evidenceLevel: "hotel_attested"
};
const conversation = {
  organizationId: base.organizationId,
  conversationReference: "conversation-opaque-001",
  occurredAt: "2027-01-10T12:00:00Z",
  influenceStatus: "influenced",
  attestedBy: "hotel-manager-demo",
  attestedAt: "2027-01-11T09:00:00Z",
  sourceReference: "synthetic-review-record-001",
  evidenceLevel: "hotel_attested"
};

test("reports paired observed staff effort without claiming Veyra saved the difference", () => {
  const report = aggregateOperationalEvidence({
    ...base, staffEffortObservations: [staff], conversationEvidence: []
  });
  assert.equal(report.staffEffortObservationCount, 1);
  assert.equal(report.measuredBaselineStaffMinutes, 18);
  assert.equal(report.observedStaffMinutes, 11);
  assert.equal(report.measuredStaffEffortDifferenceMinutes, 7);
  assert.equal(report.staffTimeSavedMinutes, null);
  assert.equal(report.causationClaimed, false);
});

test("keeps hotel-attested influenced conversations separate from staff-effort observations", () => {
  const report = aggregateOperationalEvidence({
    ...base, staffEffortObservations: [], conversationEvidence: [conversation]
  });
  assert.equal(report.hotelAttestedConversationCount, 1);
  assert.equal(report.hotelAttestedInfluencedConversationCount, 1);
  assert.equal(report.staffEffortObservationCount, 0);
  assert.equal(report.staffTimeSavedMinutes, null);
});

test("keeps absent operational evidence null instead of displaying zero", () => {
  const report = aggregateOperationalEvidence({
    ...base, staffEffortObservations: [], conversationEvidence: []
  });
  assert.equal(report.measuredBaselineStaffMinutes, null);
  assert.equal(report.observedStaffMinutes, null);
  assert.equal(report.measuredStaffEffortDifferenceMinutes, null);
  assert.equal(report.hotelAttestedConversationCount, null);
  assert.equal(report.hotelAttestedInfluencedConversationCount, null);
});

test("does not count another hotel's operational evidence", () => {
  const report = aggregateOperationalEvidence({
    ...base,
    staffEffortObservations: [{ ...staff, organizationId: "hotel-other-demo" }],
    conversationEvidence: [{ ...conversation, organizationId: "hotel-other-demo" }]
  });
  assert.equal(report.staffEffortObservationCount, 0);
  // Foreign-tenant evidence is not evidence of zero activity for this hotel.
  assert.equal(report.hotelAttestedConversationCount, null);
  assert.equal(report.hotelAttestedInfluencedConversationCount, null);
});

test("reports zero influence only when valid conversations were attested as not influenced", () => {
  const report = aggregateOperationalEvidence({
    ...base,
    staffEffortObservations: [],
    conversationEvidence: [{ ...conversation, influenceStatus: "not_influenced" }]
  });
  assert.equal(report.hotelAttestedConversationCount, 1);
  assert.equal(report.hotelAttestedInfluencedConversationCount, 0);
});

test("deduplicates identical observation and conversation references", () => {
  const report = aggregateOperationalEvidence({
    ...base,
    staffEffortObservations: [staff, { ...staff }],
    conversationEvidence: [conversation, { ...conversation }]
  });
  assert.equal(report.staffEffortObservationCount, 1);
  assert.equal(report.duplicateObservationCount, 1);
  assert.equal(report.hotelAttestedConversationCount, 1);
  assert.equal(report.duplicateConversationCount, 1);
});

test("rejects conflicting reuse of a staff observation ID", () => {
  assert.throws(() => aggregateOperationalEvidence({
    ...base,
    staffEffortObservations: [staff, { ...staff, observedMinutes: 3 }],
    conversationEvidence: []
  }), /conflicting evidence/);
});

test("rejects conflicting reuse of a conversation reference", () => {
  assert.throws(() => aggregateOperationalEvidence({
    ...base,
    staffEffortObservations: [],
    conversationEvidence: [conversation, { ...conversation, influenceStatus: "not_influenced" }]
  }), /conflicting influence evidence/);
});

test("rejects missing audit evidence and invalid durations", () => {
  assert.throws(() => aggregateOperationalEvidence({
    ...base, staffEffortObservations: [{ ...staff, sourceReference: "" }], conversationEvidence: []
  }), /auditable opaque references/);
  assert.throws(() => aggregateOperationalEvidence({
    ...base, staffEffortObservations: [{ ...staff, observedMinutes: -1 }], conversationEvidence: []
  }), /non-negative safe integer/);
});

test("uses a half-open reporting window and rejects invalid timestamps", () => {
  const atEnd = { ...staff, observationId: "obs-end", occurredAt: base.windowEnd };
  const report = aggregateOperationalEvidence({
    ...base, staffEffortObservations: [atEnd], conversationEvidence: []
  });
  assert.equal(report.staffEffortObservationCount, 0);
  assert.throws(() => aggregateOperationalEvidence({
    ...base, staffEffortObservations: [{ ...staff, occurredAt: "2027-02-30T12:00:00Z" }], conversationEvidence: []
  }));
});

test("rejects ambiguous evidence classifications", () => {
  assert.throws(() => aggregateOperationalEvidence({
    ...base, staffEffortObservations: [], conversationEvidence: [{ ...conversation, evidenceLevel: "provider_verified" }]
  }), /explicit hotel-attested evidence/);
});

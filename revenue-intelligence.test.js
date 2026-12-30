"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildRevenueIntelligence } = require("./revenue-intelligence");

function input(overrides = {}) {
  return {
    period: "2026-12", currency: "EUR",
    actualRevenueMinor: 65000000, achievableRevenueMinor: 100000000,
    actualSource: "Reconciled hotel finance report",
    estimateBasis: "Seasonally adjusted budget and sellable capacity",
    activeOffers: 3, staleOffers: 1,
    offerMetrics: { enquiries: 20, conversions: 3 },
    productionPmsConnected: false,
    ...overrides
  };
}

test("calculates progress and gap using integer minor currency units", () => {
  const report = buildRevenueIntelligence(input());
  assert.equal(report.progressPercent, 65);
  assert.equal(report.gapMinor, 35000000);
  assert.equal(report.aboveTargetMinor, 0);
  assert.equal(report.status, "below_target");
  assert.equal(report.enquiries, 20);
  assert.equal(report.conversions, 3);
});
test("handles zero revenue and targets exceeded without capping progress", () => {
  const zero = buildRevenueIntelligence(input({ actualRevenueMinor: 0 }));
  assert.equal(zero.progressPercent, 0);
  assert.equal(zero.gapMinor, 100000000);
  const above = buildRevenueIntelligence(input({ actualRevenueMinor: 125000000 }));
  assert.equal(above.progressPercent, 125);
  assert.equal(above.gapMinor, 0);
  assert.equal(above.aboveTargetMinor, 25000000);
  assert.equal(above.status, "at_or_above_target");
});
test("recovery recommendations follow the actual revenue gap, not a hardcoded percentage", () => {
  const lower = buildRevenueIntelligence(input({ actualRevenueMinor: 25000000 }));
  const example = buildRevenueIntelligence(input({ actualRevenueMinor: 65000000 }));
  const higher = buildRevenueIntelligence(input({ actualRevenueMinor: 90000000 }));
  const atTarget = buildRevenueIntelligence(input({ actualRevenueMinor: 100000000 }));
  for (const report of [lower, example, higher]) {
    assert.ok(report.recommendations.some(x => x.id === "launch-revenue-recovery-plan"));
  }
  assert.ok(!atTarget.recommendations.some(x => x.id === "launch-revenue-recovery-plan"));
});
test("ranks evidence-backed actions and never invents uplift", () => {
  const report = buildRevenueIntelligence(input());
  assert.equal(report.recommendations[0].id, "decompose-revenue-gap");
  assert.equal(report.recommendations[1].id, "launch-revenue-recovery-plan");
  assert.equal(report.recommendations[2].id, "review-offer-conversion");
  assert.ok(report.recommendations.every(x => /Not quantified|Improves/.test(x.expectedImpact)));
  assert.ok(report.limitations.some(x => x.includes("not an absolute maximum")));
});
test("does not count enquiries as sales or stale offers as valid inventory", () => {
  assert.throws(() => buildRevenueIntelligence(input({ offerMetrics: { enquiries: 2, conversions: 3 } })), /cannot exceed/);
  assert.throws(() => buildRevenueIntelligence(input({ activeOffers: 1, staleOffers: 2 })), /Stale offers/);
});
test("rejects partial enquiry or offer metrics instead of silently treating them as complete", () => {
  assert.throws(() => buildRevenueIntelligence(input({ offerMetrics: { enquiries: 12 } })), /provided together/);
  assert.throws(() => buildRevenueIntelligence(input({ offerMetrics: { conversions: 2 } })), /provided together/);
  assert.throws(() => buildRevenueIntelligence(input({ activeOffers: 4, staleOffers: undefined })), /provided together/);
  assert.throws(() => buildRevenueIntelligence(input({ activeOffers: undefined, staleOffers: 1 })), /provided together/);
});
test("handles clean offer data and a connected production PMS", () => {
  const report = buildRevenueIntelligence(input({
    staleOffers: 0, offerMetrics: { enquiries: 20, conversions: 8 },
    productionPmsConnected: true
  }));
  assert.ok(report.recommendations.some(x => x.id === "inspect-offer-enquiries"));
  assert.ok(!report.recommendations.some(x => x.id === "connect-revenue-source"));
});
test("rejects invalid period, currency, amounts and undocumented estimates", () => {
  assert.throws(() => buildRevenueIntelligence(input({ currency: "EURO" })), /currency/);
  assert.throws(() => buildRevenueIntelligence(input({ period: "2026-13" })), /period/);
  assert.throws(() => buildRevenueIntelligence(input({ achievableRevenueMinor: 0 })), /achievableRevenueMinor/);
  assert.throws(() => buildRevenueIntelligence(input({ actualRevenueMinor: Number.MAX_SAFE_INTEGER + 1 })), /actualRevenueMinor/);
  assert.throws(() => buildRevenueIntelligence(input({ estimateBasis: " " })), /estimateBasis/);
  assert.throws(() => buildRevenueIntelligence(input({ offerMetrics: [] })), /offerMetrics/);
  assert.throws(() => buildRevenueIntelligence(input({ productionPmsConnected: "yes" })), /productionPmsConnected/);
  assert.throws(() => buildRevenueIntelligence(input({ productionPmsConnected: 1 })), /productionPmsConnected/);
});

test("does not invent offer-catalogue or PMS connection findings when those metrics are unavailable", () => {
  const report = buildRevenueIntelligence(input({
    activeOffers: undefined, staleOffers: undefined, offerMetrics: undefined,
    productionPmsConnected: undefined
  }));
  assert.ok(!report.recommendations.some(x => x.id === "review-add-on-offers"));
  assert.ok(!report.recommendations.some(x => x.id === "connect-revenue-source"));
  assert.ok(!report.recommendations.some(x => x.id === "inspect-offer-enquiries"));
  assert.equal(report.activeOffers, null);
  assert.equal(report.staleOffers, null);
  assert.equal(report.enquiries, null);
  assert.equal(report.conversions, null);
});

test("reports unavailable offer counts as unknown rather than zero", () => {
  const report = buildRevenueIntelligence(input({
    activeOffers: undefined, staleOffers: undefined, offerMetrics: undefined,
    productionPmsConnected: false
  }));
  assert.equal(report.activeOffers, null);
  assert.equal(report.staleOffers, null);
  assert.ok(report.recommendations.some(x => x.id === "connect-revenue-source"));
});
test("rounds progress to one decimal and keeps the exact integer gap", () => {
  const report = buildRevenueIntelligence(input({
    actualRevenueMinor: 33333,
    achievableRevenueMinor: 100000,
    activeOffers: 0,
    staleOffers: 0,
    offerMetrics: { enquiries: 0, conversions: 0 },
    productionPmsConnected: true
  }));
  assert.equal(report.progressPercent, 33.3);
  assert.equal(report.gapMinor, 66667);
});

test("returns immutable report and recommendation collections", () => {
  const report = buildRevenueIntelligence(input());
  assert.ok(Object.isFrozen(report));
  assert.ok(Object.isFrozen(report.recommendations));
  assert.ok(report.recommendations.every(Object.isFrozen));
  assert.ok(Object.isFrozen(report.limitations));
});

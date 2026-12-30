"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildRevenueIntelligence } = require("../revenue-intelligence");
function input(overrides = {}) {
  return {
    period: "2026-12", currency: "EUR", actualRevenueMinor: 65000000,
    achievableRevenueMinor: 100000000, actualSource: "Hotel finance monthly revenue report",
    estimateBasis: "Budgeted capacity and seasonally adjusted demand estimate",
    activeOffers: 3, staleOffers: 1, offerMetrics: { enquiries: 20, conversions: 3 },
    productionPmsConnected: false, ...overrides
  };
}
test("calculates progress and remaining revenue gap using minor currency units", () => {
  const report = buildRevenueIntelligence(input());
  assert.equal(report.progressPercent, 65);
  assert.equal(report.gapMinor, 35000000);
  assert.equal(report.aboveTargetMinor, 0);
  assert.equal(report.status, "below_target");
});
test("does not cap progress when actual revenue exceeds the estimate", () => {
  const report = buildRevenueIntelligence(input({ actualRevenueMinor: 125000000 }));
  assert.equal(report.progressPercent, 125);
  assert.equal(report.gapMinor, 0);
  assert.equal(report.aboveTargetMinor, 25000000);
  assert.equal(report.status, "at_or_above_target");
});
test("ranks evidence-backed actions without inventing uplift", () => {
  const report = buildRevenueIntelligence(input());
  assert.equal(report.recommendations[0].id, "decompose-revenue-gap");
  assert.equal(report.recommendations[1].id, "verify-offer-availability");
  assert.equal(report.recommendations[2].id, "review-offer-conversion");
  assert.ok(report.recommendations.every(item => item.expectedImpact.includes("Not quantified") || item.expectedImpact.includes("Improves")));
  assert.ok(report.limitations.some(item => item.includes("not an absolute maximum")));
});
test("handles a clean offer funnel and connected production PMS", () => {
  const report = buildRevenueIntelligence(input({ staleOffers: 0, offerMetrics: { enquiries: 20, conversions: 8 }, productionPmsConnected: true }));
  assert.ok(report.recommendations.some(item => item.id === "inspect-offer-enquiries"));
  assert.ok(!report.recommendations.some(item => item.id === "connect-revenue-source"));
});
test("rejects invalid currencies, periods, targets and unsafe amounts", () => {
  assert.throws(() => buildRevenueIntelligence(input({ currency: "EURO" })), /currency/);
  assert.throws(() => buildRevenueIntelligence(input({ period: "2026-13" })), /period/);
  assert.throws(() => buildRevenueIntelligence(input({ achievableRevenueMinor: 0 })), /achievableRevenueMinor/);
  assert.throws(() => buildRevenueIntelligence(input({ actualRevenueMinor: Number.MAX_SAFE_INTEGER + 1 })), /actualRevenueMinor/);
  assert.throws(() => buildRevenueIntelligence(input({ offerMetrics: { enquiries: 2, conversions: 3 } })), /cannot exceed/);
  assert.throws(() => buildRevenueIntelligence(input({ estimateBasis: " " })), /estimate/);
});

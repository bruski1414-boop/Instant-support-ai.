"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzeRevenueOpportunity } = require("./revenue-intelligence");

test("scores revenue capture against the hotel's own target", () => {
  const result = analyzeRevenueOpportunity({
    enquiries: 100, conversions: 13, confirmedRevenueMinor: 130000,
    targetConversionRatePercent: 20, pendingReviewCount: 4
  });
  assert.equal(result.status, "ready");
  assert.equal(result.conversionRatePercent, 13);
  assert.equal(result.scorePercent, 65);
  assert.equal(result.gapConversions, 7);
  assert.equal(result.estimatedRevenueGapMinor, 70000);
  assert.equal(result.recommendations[0].title, "Close the measurement gap");
  assert.equal(result.recommendations[1].title, "Fix the conversion bottleneck first");
});

test("does not invent a revenue gap when no confirmed sale establishes an average", () => {
  const result = analyzeRevenueOpportunity({
    enquiries: 12, conversions: 0, confirmedRevenueMinor: 0,
    targetConversionRatePercent: 25
  });
  assert.equal(result.estimatedRevenueGapMinor, null);
  assert.equal(result.averageSaleMinor, null);
});

test("requires an explicit valid hotel target", () => {
  assert.equal(analyzeRevenueOpportunity({
    enquiries: 10, conversions: 2, confirmedRevenueMinor: 5000,
    targetConversionRatePercent: 0
  }).status, "needs_target");
});

test("does not blend negative, non-finite or impossible counts", () => {
  assert.throws(() => analyzeRevenueOpportunity({
    enquiries: 2, conversions: 3, confirmedRevenueMinor: 10,
    targetConversionRatePercent: 20
  }), TypeError);
  assert.throws(() => analyzeRevenueOpportunity({
    enquiries: NaN, conversions: 0, confirmedRevenueMinor: 0,
    targetConversionRatePercent: 20
  }), TypeError);
});

test("recommends measurement setup when there are no enquiries", () => {
  const result = analyzeRevenueOpportunity({
    enquiries: 0, conversions: 0, confirmedRevenueMinor: 0,
    targetConversionRatePercent: 20
  });
  assert.equal(result.scorePercent, 0);
  assert.equal(result.recommendations[0].title, "Create measurable offer demand");
});

test("does not penalise performance above the hotel target", () => {
  const result = analyzeRevenueOpportunity({
    enquiries: 10, conversions: 4, confirmedRevenueMinor: 40000,
    targetConversionRatePercent: 20
  });
  assert.equal(result.scorePercent, 200);
  assert.equal(result.gapConversions, 0);
  assert.equal(result.recommendations[0].title, "Protect what is working");
});

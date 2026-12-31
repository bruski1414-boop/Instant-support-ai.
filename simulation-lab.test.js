"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { simulateBusinessScenario } = require("./simulation-lab");

const baseline = {
  monthlyUnits: 100,
  revenuePerUnitMinor: 10000,
  variableCostPerUnitMinor: 4000,
  fixedCostsMinor: 200000,
};
const scenarios = {
  low: { volumeChangePercent: -10, priceChangePercent: 0, variableCostChangePercent: 0, additionalFixedCostMinor: 10000 },
  base: { volumeChangePercent: 0, priceChangePercent: 0, variableCostChangePercent: 0, additionalFixedCostMinor: 0 },
  high: { volumeChangePercent: 10, priceChangePercent: 2, variableCostChangePercent: -2, additionalFixedCostMinor: 20000 },
};

test("calculates baseline and three reproducible scenario estimates", () => {
  const result = simulateBusinessScenario({ baseline, scenarios, currencyMinorUnit: "GBP pennies" });
  assert.equal(result.status, "scenario_estimate");
  assert.equal(result.baseline.operatingContributionMinor, 400000);
  assert.equal(result.scenarios.base.operatingContributionMinor, 400000);
  assert.equal(result.scenarios.low.monthlyUnits, 90);
  assert.equal(result.sensitivity.largestContribution, "high");
  assert.equal(result.sensitivity.smallestContribution, "low");
  assert.equal(result.limitations.length, 3);
});

test("applies volume, price, variable-cost and fixed-cost assumptions transparently", () => {
  const result = simulateBusinessScenario({ baseline, scenarios });
  assert.equal(result.scenarios.high.monthlyUnits, 110);
  assert.equal(result.scenarios.high.revenueMinor, 1122000);
  assert.equal(result.scenarios.high.variableCostsMinor, 431200);
  assert.equal(result.scenarios.high.fixedCostsMinor, 220000);
  assert.equal(result.scenarios.high.operatingContributionMinor, 470800);
});

test("requires all three named scenarios", () => {
  assert.throws(() => simulateBusinessScenario({ baseline, scenarios: { base: scenarios.base } }), /low, base and high/);
});

test("rejects malformed baseline and scenario values", () => {
  assert.throws(() => simulateBusinessScenario(null), /input object is required/);
  assert.throws(() => simulateBusinessScenario({ baseline: {}, scenarios }), /monthlyUnits/);
  assert.throws(() => simulateBusinessScenario({ baseline: { ...baseline, variableCostPerUnitMinor: 12000 }, scenarios }), /cannot exceed/);
  assert.throws(() => simulateBusinessScenario({ baseline, scenarios: { ...scenarios, base: { ...scenarios.base, volumeChangePercent: 1200 } } }), /between -100 and 1000/);
  assert.throws(() => simulateBusinessScenario({ baseline, scenarios: { ...scenarios, low: { ...scenarios.low, additionalFixedCostMinor: -1 } } }), /safe integer/);
});

test("rejects unsafe integer overflow rather than silently returning imprecise money", () => {
  const huge = { monthlyUnits: 1000000000, revenuePerUnitMinor: 1000000000, variableCostPerUnitMinor: 1, fixedCostsMinor: 0 };
  assert.throws(() => simulateBusinessScenario({ baseline: huge, scenarios }), /safe integer precision/);
});

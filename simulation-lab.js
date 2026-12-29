"use strict";

function finite(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(label + " must be a finite number.");
  }
  return value;
}

function integer(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(label + " must be a safe integer greater than or equal to " + minimum + ".");
  }
  return value;
}

function validateScenario(name, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(name + " assumptions are required.");
  }
  const volumeChangePercent = finite(value.volumeChangePercent, name + ".volumeChangePercent");
  const priceChangePercent = finite(value.priceChangePercent, name + ".priceChangePercent");
  const variableCostChangePercent = finite(value.variableCostChangePercent, name + ".variableCostChangePercent");
  const additionalFixedCostMinor = integer(value.additionalFixedCostMinor, name + ".additionalFixedCostMinor");
  for (const [field, amount] of [["volumeChangePercent", volumeChangePercent], ["priceChangePercent", priceChangePercent], ["variableCostChangePercent", variableCostChangePercent]]) {
    if (amount < -100 || amount > 1000) throw new RangeError(name + "." + field + " must be between -100 and 1000.");
  }
  return { volumeChangePercent, priceChangePercent, variableCostChangePercent, additionalFixedCostMinor };
}

function simulateBusinessScenario(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("A simulation input object is required.");
  }
  const baseline = input.baseline;
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) {
    throw new TypeError("Baseline assumptions are required.");
  }
  const monthlyUnits = integer(baseline.monthlyUnits, "baseline.monthlyUnits", 1);
  const revenuePerUnitMinor = integer(baseline.revenuePerUnitMinor, "baseline.revenuePerUnitMinor");
  const variableCostPerUnitMinor = integer(baseline.variableCostPerUnitMinor, "baseline.variableCostPerUnitMinor");
  const fixedCostsMinor = integer(baseline.fixedCostsMinor, "baseline.fixedCostsMinor");
  if (variableCostPerUnitMinor > revenuePerUnitMinor) {
    throw new RangeError("Baseline variable cost cannot exceed revenue per unit.");
  }
  const scenarios = input.scenarios;
  if (!scenarios || typeof scenarios !== "object" || Array.isArray(scenarios)) {
    throw new TypeError("Named scenario assumptions are required.");
  }
  const names = ["low", "base", "high"];
  if (names.some(name => !Object.prototype.hasOwnProperty.call(scenarios, name))) {
    throw new TypeError("low, base and high scenarios are all required.");
  }
  const baselineRevenueMinor = monthlyUnits * revenuePerUnitMinor;
  const baselineVariableCostsMinor = monthlyUnits * variableCostPerUnitMinor;
  const baselineOperatingContributionMinor = baselineRevenueMinor - baselineVariableCostsMinor - fixedCostsMinor;
  if (![baselineRevenueMinor, baselineVariableCostsMinor, baselineOperatingContributionMinor].every(Number.isSafeInteger)) {
    throw new RangeError("Baseline calculation exceeds safe integer precision.");
  }

  const results = {};
  for (const name of names) {
    const assumptions = validateScenario(name, scenarios[name]);
    const units = Math.round(monthlyUnits * (1 + assumptions.volumeChangePercent / 100));
    const revenuePerUnit = Math.round(revenuePerUnitMinor * (1 + assumptions.priceChangePercent / 100));
    const variableCostPerUnit = Math.round(variableCostPerUnitMinor * (1 + assumptions.variableCostChangePercent / 100));
    if (units < 0 || revenuePerUnit < 0 || variableCostPerUnit < 0) {
      throw new RangeError(name + " scenario produces a negative operating input.");
    }
    const revenueMinor = units * revenuePerUnit;
    const variableCostsMinor = units * variableCostPerUnit;
    const fixedCostsScenarioMinor = fixedCostsMinor + assumptions.additionalFixedCostMinor;
    const operatingContributionMinor = revenueMinor - variableCostsMinor - fixedCostsScenarioMinor;
    if (![revenueMinor, variableCostsMinor, fixedCostsScenarioMinor, operatingContributionMinor].every(Number.isSafeInteger)) {
      throw new RangeError(name + " scenario exceeds safe integer precision.");
    }
    results[name] = {
      assumptions,
      monthlyUnits: units,
      revenueMinor,
      variableCostsMinor,
      fixedCostsMinor: fixedCostsScenarioMinor,
      operatingContributionMinor,
      changeVsBaselineMinor: operatingContributionMinor - baselineOperatingContributionMinor,
    };
  }

  return {
    status: "scenario_estimate",
    currencyMinorUnit: input.currencyMinorUnit || "unspecified",
    baseline: {
      monthlyUnits,
      revenueMinor: baselineRevenueMinor,
      variableCostsMinor: baselineVariableCostsMinor,
      fixedCostsMinor,
      operatingContributionMinor: baselineOperatingContributionMinor,
    },
    scenarios: results,
    sensitivity: {
      largestContribution: Object.entries(results).sort((a, b) => b[1].operatingContributionMinor - a[1].operatingContributionMinor)[0][0],
      smallestContribution: Object.entries(results).sort((a, b) => a[1].operatingContributionMinor - b[1].operatingContributionMinor)[0][0],
    },
    limitations: [
      "These are arithmetic scenario estimates, not forecasts or guaranteed outcomes.",
      "Results depend entirely on the supplied assumptions and do not account for taxes, financing, seasonality or capacity constraints.",
      "No real-world action is performed by this simulation.",
    ],
  };
}

module.exports = { simulateBusinessScenario };

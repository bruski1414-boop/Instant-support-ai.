"use strict";

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const EVIDENCE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{2,127}$/;

function nonNegativeNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(label + " must be a finite non-negative number.");
  }
  return value;
}

function validatePeriod(period, label) {
  if (!period || typeof period !== "object" || Array.isArray(period)) {
    throw new TypeError(label + " period is required.");
  }
  const conversations = nonNegativeNumber(period.conversations, label + ".conversations");
  const averageFirstResponseMinutes = nonNegativeNumber(
    period.averageFirstResponseMinutes, label + ".averageFirstResponseMinutes"
  );
  const averageResolutionMinutes = nonNegativeNumber(
    period.averageResolutionMinutes, label + ".averageResolutionMinutes"
  );
  if (!Number.isSafeInteger(conversations)) {
    throw new TypeError(label + ".conversations must be a safe integer.");
  }
  return { conversations, averageFirstResponseMinutes, averageResolutionMinutes };
}

function buildCustomerValueReport(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("A customer value report input object is required.");
  }
  if (!Number.isInteger(input.periodDays) || input.periodDays < 1 || input.periodDays > 366) {
    throw new TypeError("periodDays must be an integer between 1 and 366.");
  }
  const baseline = validatePeriod(input.baseline, "baseline");
  const current = validatePeriod(input.current, "current");
  if (baseline.conversations < 1 || current.conversations < 1) {
    throw new TypeError("Both periods need at least one conversation.");
  }
  if (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length === 0 ||
      input.evidenceRefs.some(ref => typeof ref !== "string" || !EVIDENCE_PATTERN.test(ref)) ||
      new Set(input.evidenceRefs).size !== input.evidenceRefs.length) {
    throw new TypeError("evidenceRefs must contain unique, valid source identifiers.");
  }

  const staffHoursSaved = input.staffHoursSaved === undefined
    ? null
    : nonNegativeNumber(input.staffHoursSaved, "staffHoursSaved");
  const hourlyCost = input.hourlyCost === undefined
    ? null
    : nonNegativeNumber(input.hourlyCost, "hourlyCost");
  const currency = input.currency === undefined ? null : input.currency;
  if ((hourlyCost !== null || currency !== null) &&
      (hourlyCost === null || typeof currency !== "string" || !CURRENCY_PATTERN.test(currency))) {
    throw new TypeError("hourlyCost and a three-letter uppercase currency code must be supplied together.");
  }
  if (hourlyCost !== null && staffHoursSaved === null) {
    throw new TypeError("staffHoursSaved is required before estimating labour value.");
  }

  const responseDelta = Number((current.averageFirstResponseMinutes - baseline.averageFirstResponseMinutes).toFixed(2));
  const resolutionDelta = Number((current.averageResolutionMinutes - baseline.averageResolutionMinutes).toFixed(2));
  const labourValue = staffHoursSaved !== null && hourlyCost !== null
    ? Number((staffHoursSaved * hourlyCost).toFixed(2))
    : null;

  return {
    status: "evidence_attached",
    periodDays: input.periodDays,
    comparison: {
      baselineConversations: baseline.conversations,
      currentConversations: current.conversations,
      averageFirstResponseMinutes: {
        baseline: baseline.averageFirstResponseMinutes,
        current: current.averageFirstResponseMinutes,
        changeMinutes: responseDelta,
        direction: responseDelta < 0 ? "faster" : responseDelta > 0 ? "slower" : "unchanged",
      },
      averageResolutionMinutes: {
        baseline: baseline.averageResolutionMinutes,
        current: current.averageResolutionMinutes,
        changeMinutes: resolutionDelta,
        direction: resolutionDelta < 0 ? "faster" : resolutionDelta > 0 ? "slower" : "unchanged",
      },
    },
    measuredStaffHoursSaved: staffHoursSaved,
    estimatedLabourValue: labourValue === null ? null : { amount: labourValue, currency, basis: "customer_supplied_hours_and_hourly_cost" },
    evidenceRefs: [...input.evidenceRefs],
    limitations: [
      "This report describes the supplied comparison data; it does not establish that Veyra caused the change.",
      "A change in average response or resolution time is not automatically a financial saving.",
      "Estimated labour value is a scenario based only on customer-supplied measured hours and hourly cost; it is not audited savings or ROI.",
      "Conversation counts and evidence references must be reconciled against the organisation's source systems.",
    ],
  };
}

module.exports = { buildCustomerValueReport };

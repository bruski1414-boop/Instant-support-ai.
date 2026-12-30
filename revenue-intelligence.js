"use strict";

function safeMinor(value, label, positive = false) {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    throw new TypeError(label + " must be a safe integer in minor currency units.");
  }
  return value;
}
function count(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 100000000) {
    throw new TypeError(label + " must be a non-negative integer.");
  }
  return value;
}
function buildRevenueIntelligence(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Revenue intelligence inputs are required.");
  const actualRevenueMinor = safeMinor(input.actualRevenueMinor, "actualRevenueMinor");
  const achievableRevenueMinor = safeMinor(input.achievableRevenueMinor, "achievableRevenueMinor", true);
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError("A three-letter currency code is required.");
  const period = typeof input.period === "string" ? input.period : "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new TypeError("period must use YYYY-MM format.");
  const actualSource = typeof input.actualSource === "string" ? input.actualSource.trim() : "";
  const estimateBasis = typeof input.estimateBasis === "string" ? input.estimateBasis.trim() : "";
  if (actualSource.length < 5 || actualSource.length > 300) throw new TypeError("A short source description for actual revenue is required.");
  if (estimateBasis.length < 5 || estimateBasis.length > 500) throw new TypeError("The achievable-revenue estimate needs a documented basis.");
  const metrics = input.offerMetrics || {};
  const enquiries = count(metrics.enquiries === undefined ? 0 : metrics.enquiries, "offerMetrics.enquiries");
  const conversions = count(metrics.conversions === undefined ? 0 : metrics.conversions, "offerMetrics.conversions");
  const activeOffers = count(input.activeOffers === undefined ? 0 : input.activeOffers, "activeOffers");
  const staleOffers = count(input.staleOffers === undefined ? 0 : input.staleOffers, "staleOffers");
  if (conversions > enquiries) throw new RangeError("Offer conversions cannot exceed enquiries.");
  if (staleOffers > activeOffers) throw new RangeError("Stale offers cannot exceed active offers.");
  const progressPercent = Number((actualRevenueMinor / achievableRevenueMinor * 100).toFixed(1));
  if (!Number.isFinite(progressPercent)) throw new RangeError("Revenue progress is outside the supported numeric range.");
  const gapMinor = Math.max(0, achievableRevenueMinor - actualRevenueMinor);
  const aboveTargetMinor = Math.max(0, actualRevenueMinor - achievableRevenueMinor);
  const recommendations = [];
  if (gapMinor > 0) recommendations.push({
    id: "decompose-revenue-gap", priority: "high", title: "Break the revenue gap into measurable drivers",
    detail: "Compare available and sold room nights, average daily rate, channel mix, cancellations, upgrades and paid guest experiences. Identify the largest evidenced constraint, then test a targeted change that protects contribution margin instead of applying blanket discounts.",
    evidence: "The current gap is " + gapMinor + " minor currency units (" + currency + ") for " + period + ".",
    expectedImpact: "Not quantified. Measure the result against the same period and comparable demand conditions."
  });
  if (progressPercent <= 65) recommendations.push({
    id: "launch-revenue-recovery-plan", priority: "high", title: "Run a focused revenue recovery review",
    detail: "Work through five checks with the hotel manager: (1) confirm every sellable room and date is accurately available across approved booking channels; (2) compare occupancy and average daily rate by date and channel before changing prices; (3) review unanswered enquiries, abandoned booking steps and response delays; (4) offer relevant upgrades, dining or experiences only where capacity, fulfilment and contribution margin are confirmed; (5) review confirmed bookings and net revenue daily, then keep changes that improve results without harming guest experience.",
    evidence: "Actual revenue is " + progressPercent + "% of the hotel's documented achievable-revenue estimate for " + period + ".",
    expectedImpact: "Not quantified; no uplift is assumed. Record a baseline, test one change at a time and verify completed revenue against the finance or PMS source."
  });
  if (staleOffers > 0) recommendations.push({
    id: "verify-offer-availability", priority: "high", title: "Verify active offers and availability",
    detail: "Review active offers whose availability checks are missing or stale, then update only offers the hotel can fulfil.",
    evidence: staleOffers + " active offer(s) need a fresh availability check.",
    expectedImpact: "Not quantified. Measure confirmed sales after the checks."
  });
  if (enquiries >= 5 && conversions / enquiries < 0.25) recommendations.push({
    id: "review-offer-conversion", priority: "high", title: "Review the guest offer conversion journey",
    detail: "Sample recent offer enquiries that did not convert. Check relevance, response speed, price clarity and whether staff follow-up was completed.",
    evidence: conversions + " confirmed conversion(s) from " + enquiries + " recorded enquiries in this reporting period.",
    expectedImpact: "Not quantified. Test one change at a time and compare later periods."
  });
  else if (enquiries > 0) recommendations.push({
    id: "inspect-offer-enquiries", priority: "medium", title: "Inspect offer enquiries by category",
    detail: "Review which extras guests ask about and compare those requests with confirmed sales before changing the offer mix.",
    evidence: conversions + " confirmed conversion(s) from " + enquiries + " recorded enquiries.",
    expectedImpact: "Not quantified. Use confirmed sales, not enquiry counts, to measure results."
  });
  if (activeOffers === 0) recommendations.push({
    id: "review-add-on-offers", priority: "medium", title: "Review the hotel's additional-service offer catalogue",
    detail: "If the hotel sells extras such as dining, spa, transfers or experiences, add only hotel-approved offers with accurate prices and availability.",
    evidence: "No currently active offers were found in this workspace.",
    expectedImpact: "Not quantified. Offers and enquiries are not revenue until a sale is confirmed."
  });
  recommendations.push({
    id: "review-revenue-assumptions", priority: "medium", title: "Recheck the achievable-revenue assumptions",
    detail: "Compare the target with room capacity, occupancy, seasonality, channel mix, staffing and operating constraints. Update it when the underlying assumptions change.",
    evidence: "The achievable figure is a hotel-entered estimate, not a guaranteed maximum or independently verified forecast.",
    expectedImpact: "Improves the benchmark; it does not itself create revenue."
  });
  if (input.productionPmsConnected !== true) recommendations.push({
    id: "connect-revenue-source", priority: "medium", title: "Connect an approved PMS or finance data source",
    detail: "Use a supported, hotel-authorised integration to reconcile room, booking and payment totals. Do not treat a sandbox connection as live data.",
    evidence: "No connected production PMS was recorded for this workspace.",
    expectedImpact: "Improves data coverage and freshness; no revenue uplift is assumed."
  });
  const priorityOrder = { high: 0, medium: 1, low: 2 };
  const evidenceStrengthById = {
    "decompose-revenue-gap": "Hotel-entered benchmark signal",
    "launch-revenue-recovery-plan": "Hotel-entered benchmark signal",
    "verify-offer-availability": "Direct offer-system evidence",
    "review-offer-conversion": "Recorded enquiry and conversion counts",
    "inspect-offer-enquiries": "Recorded enquiry and conversion counts",
    "review-add-on-offers": "Current offer-catalogue state",
    "review-revenue-assumptions": "Hotel-entered assumptions",
    "connect-revenue-source": "Recorded integration status"
  };
  recommendations.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]);
  const recommendationsWithEvidence = recommendations.map(item => ({
    ...item, evidenceStrength: evidenceStrengthById[item.id] || "Operational review"
  }));
  return Object.freeze({
    period, currency, actualRevenueMinor, achievableRevenueMinor, progressPercent, gapMinor, aboveTargetMinor,
    status: gapMinor > 0 ? "below_target" : "at_or_above_target",
    actualSource, estimateBasis, estimateType: "hotel_entered_achievable_revenue_estimate",
    activeOffers, staleOffers,
    recommendations: Object.freeze(recommendationsWithEvidence.map(item => Object.freeze(item))),
    limitations: Object.freeze([
      "The percentage compares hotel-entered actual revenue with a hotel-entered achievable-revenue estimate for the same period and currency.",
      "The estimate is not an absolute maximum, independent forecast or guarantee.",
      "Recommendations are operational suggestions; no financial uplift is predicted and no action is taken automatically.",
      "Revenue should be reconciled with the hotel's accounting or PMS source before management decisions."
    ])
  });
}
module.exports = { buildRevenueIntelligence };

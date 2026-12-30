"use strict";

/**
 * Revenue Intelligence calculation core.
 * Inputs must come from a tenant-authorised, reconciled finance/PMS workflow.
 * This module never estimates uplift or performs operational changes.
 */
function integer(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(name + " must be a safe integer in the supported range.");
  }
  return value;
}
function text(value, name, min, max) {
  if (typeof value !== "string" || value.trim().length < min || value.trim().length > max) {
    throw new TypeError(name + " must be a string between " + min + " and " + max + " characters.");
  }
  return value.trim();
}
function buildRevenueIntelligence(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Revenue intelligence inputs are required.");
  const actualRevenueMinor = integer(input.actualRevenueMinor, "actualRevenueMinor");
  const achievableRevenueMinor = integer(input.achievableRevenueMinor, "achievableRevenueMinor", { min: 1 });
  const currency = text(input.currency, "currency", 3, 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError("currency must be a three-letter ISO currency code.");
  const period = text(input.period, "period", 7, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new TypeError("period must use YYYY-MM format.");
  const actualSource = text(input.actualSource, "actualSource", 5, 300);
  const estimateBasis = text(input.estimateBasis, "estimateBasis", 5, 500);
  const offerMetrics = input.offerMetrics === undefined ? null : input.offerMetrics;
  if (offerMetrics !== null && (!offerMetrics || typeof offerMetrics !== "object" || Array.isArray(offerMetrics))) throw new TypeError("offerMetrics must be an object.");
  const enquiries = offerMetrics && offerMetrics.enquiries !== undefined
    ? integer(offerMetrics.enquiries, "offerMetrics.enquiries", { max: 100000000 }) : null;
  const conversions = offerMetrics && offerMetrics.conversions !== undefined
    ? integer(offerMetrics.conversions, "offerMetrics.conversions", { max: 100000000 }) : null;
  const activeOffers = input.activeOffers === undefined ? null : integer(input.activeOffers, "activeOffers", { max: 100000000 });
  const staleOffers = input.staleOffers === undefined ? null : integer(input.staleOffers, "staleOffers", { max: 100000000 });
  if ((enquiries === null) !== (conversions === null)) {
    throw new TypeError("Enquiries and conversions must be provided together.");
  }
  if ((activeOffers === null) !== (staleOffers === null)) {
    throw new TypeError("Active and stale offer counts must be provided together.");
  }
  if (input.productionPmsConnected !== undefined && typeof input.productionPmsConnected !== "boolean") {
    throw new TypeError("productionPmsConnected must be a boolean when provided.");
  }
  if (enquiries !== null && conversions !== null && conversions > enquiries) throw new RangeError("Offer conversions cannot exceed enquiries.");
  if (activeOffers !== null && staleOffers !== null && staleOffers > activeOffers) throw new RangeError("Stale offers cannot exceed active offers.");

  const progressPercent = Number((actualRevenueMinor / achievableRevenueMinor * 100).toFixed(1));
  if (!Number.isFinite(progressPercent)) throw new RangeError("Revenue progress is outside the supported numeric range.");
  const gapMinor = Math.max(0, achievableRevenueMinor - actualRevenueMinor);
  const aboveTargetMinor = Math.max(0, actualRevenueMinor - achievableRevenueMinor);
  const recommendations = [];
  const add = (id, priority, title, detail, evidence, evidenceStrength, expectedImpact) =>
    recommendations.push({ id, priority, title, detail, evidence, evidenceStrength, expectedImpact });

  if (gapMinor > 0) add(
    "decompose-revenue-gap", "high", "Break the revenue gap into measurable drivers",
    "Compare sellable room nights, occupancy, average daily rate, channel mix, cancellations, upgrades and paid guest experiences. Identify the largest evidenced constraint, then test a targeted change that protects contribution margin instead of applying blanket discounts.",
    "The current gap is " + gapMinor + " minor currency units (" + currency + ") for " + period + ".",
    "Hotel-entered benchmark signal",
    "Not quantified. Compare the result with the same period and comparable demand conditions."
  );
  if (gapMinor > 0) add(
    "launch-revenue-recovery-plan", "high", "Run a focused revenue recovery review",
    "Confirm sellable inventory and channel accuracy; compare occupancy and average daily rate by date; review unanswered enquiries and booking friction; check that upgrades and extras are fulfilable and margin-positive; then measure confirmed net revenue daily. Change one factor at a time.",
    "Actual revenue is " + progressPercent + "% of the hotel's documented achievable-revenue estimate for " + period + ".",
    "Hotel-entered benchmark signal",
    "Not quantified. Record a baseline and verify completed revenue against the finance or PMS source."
  );
  if (staleOffers !== null && staleOffers > 0) add(
    "verify-offer-availability", "high", "Verify active offers and availability",
    "Review offers with missing or stale availability checks, then update only offers the hotel can fulfil.",
    staleOffers + " active offer(s) need a fresh availability check.",
    "Direct offer-system evidence",
    "Not quantified. Measure confirmed sales after the checks."
  );
  if (enquiries !== null && conversions !== null && enquiries >= 5 && conversions / enquiries < 0.25) add(
    "review-offer-conversion", "high", "Review the guest offer conversion journey",
    "Sample recent offer enquiries that did not convert. Check relevance, response speed, price clarity and whether staff follow-up was completed.",
    conversions + " confirmed conversion(s) from " + enquiries + " recorded enquiries.",
    "Recorded enquiry and conversion counts",
    "Not quantified. Test one change at a time and compare later periods."
  );
  else if (enquiries !== null && conversions !== null && enquiries > 0) add(
    "inspect-offer-enquiries", "medium", "Inspect offer enquiries by category",
    "Review which extras guests ask about and compare those requests with confirmed sales before changing the offer mix.",
    conversions + " confirmed conversion(s) from " + enquiries + " recorded enquiries.",
    "Recorded enquiry and conversion counts",
    "Not quantified. Use confirmed sales, not enquiry counts, to measure results."
  );
  if (activeOffers !== null && activeOffers === 0) add(
    "review-add-on-offers", "medium", "Review the hotel's additional-service catalogue",
    "If the hotel sells dining, spa, transfers or experiences, add only hotel-approved offers with accurate prices and availability.",
    "No currently active offers were found in this workspace.",
    "Current offer-catalogue state",
    "Not quantified. Offers and enquiries are not revenue until a sale is confirmed."
  );
  add(
    "review-revenue-assumptions", "medium", "Recheck the achievable-revenue assumptions",
    "Compare the target with room capacity, occupancy, seasonality, channel mix, staffing and operating constraints. Update it when the underlying assumptions change.",
    "The achievable figure is a hotel-entered estimate, not a guaranteed maximum or independently verified forecast.",
    "Hotel-entered assumptions",
    "Improves the benchmark; it does not itself create revenue."
  );
  if (input.productionPmsConnected === false) add(
    "connect-revenue-source", "medium", "Connect an approved PMS or finance data source",
    "Use a supported, hotel-authorised integration to reconcile room, booking and payment totals. A sandbox connection must never be labelled live.",
    "This prototype does not yet have an approved live PMS or finance connector.",
    "Recorded integration status",
    "Improves data coverage and freshness; no revenue uplift is assumed."
  );

  const order = { high: 0, medium: 1, low: 2 };
  recommendations.sort((a, b) => order[a.priority] - order[b.priority] || a.id.localeCompare(b.id));
  return Object.freeze({
    period, currency, actualRevenueMinor, achievableRevenueMinor, progressPercent,
    gapMinor, aboveTargetMinor,
    status: gapMinor > 0 ? "below_target" : "at_or_above_target",
    actualSource, estimateBasis,
    estimateType: "hotel_entered_achievable_revenue_estimate",
    enquiries,
    conversions,
    activeOffers,
    staleOffers,
    recommendations: Object.freeze(recommendations.map(item => Object.freeze(item))),
    limitations: Object.freeze([
      "The percentage compares hotel-entered actual revenue with a hotel-entered estimate for the same period and currency.",
      "The estimate is not an absolute maximum, independent forecast or guarantee.",
      "Recommendations are operational suggestions; no financial uplift is predicted and no action is taken automatically.",
      "Revenue must be reconciled with the hotel's authoritative accounting or PMS source before management decisions."
    ])
  });
}
module.exports = { buildRevenueIntelligence };

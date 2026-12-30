"use strict";

function analyzeRevenueOpportunity(input) {
  const enquiries = Number(input.enquiries);
  const conversions = Number(input.conversions);
  const confirmedRevenueMinor = Number(input.confirmedRevenueMinor);
  const targetConversionRatePercent = Number(input.targetConversionRatePercent);
  const pendingReviewCount = Number(input.pendingReviewCount || 0);

  if (![enquiries, conversions, confirmedRevenueMinor, pendingReviewCount].every(Number.isFinite) ||
      enquiries < 0 || conversions < 0 || conversions > enquiries ||
      confirmedRevenueMinor < 0 || pendingReviewCount < 0) {
    throw new TypeError("Revenue inputs must be finite, non-negative counts and amounts.");
  }
  if (!Number.isFinite(targetConversionRatePercent) ||
      targetConversionRatePercent <= 0 || targetConversionRatePercent > 100) {
    return { status: "needs_target", message: "Enter a hotel-approved target conversion rate between 0 and 100%." };
  }

  const conversionRatePercent = enquiries === 0 ? 0 : conversions / enquiries * 100;
  const targetConversions = enquiries * targetConversionRatePercent / 100;
  const averageSaleMinor = conversions > 0 ? confirmedRevenueMinor / conversions : null;
  const gapConversions = Math.max(0, targetConversions - conversions);
  const estimatedRevenueGapMinor = averageSaleMinor === null ? null : Math.round(gapConversions * averageSaleMinor);
  const scorePercent = targetConversionRatePercent === 0 ? 0 : conversionRatePercent / targetConversionRatePercent * 100;

  const recommendations = [];
  if (pendingReviewCount > 0) {
    recommendations.push({
      priority: "high",
      title: "Close the measurement gap",
      action: "Review each open offer enquiry and mark it as a completed sale or no sale. Do not count unverified enquiries as revenue."
    });
  }
  if (enquiries === 0) {
    recommendations.push({
      priority: "high",
      title: "Create measurable offer demand",
      action: "Check that relevant, manager-approved offers are visible in guest conversations, then measure enquiries before judging conversion."
    });
  } else if (scorePercent <= 65) {
    recommendations.push({
      priority: "high",
      title: "Fix the conversion bottleneck first",
      action: "Review recent lost enquiries with staff. Check whether the offer was relevant, availability was current, the price and conditions were clear, and the guest received a timely follow-up."
    });
    recommendations.push({
      priority: "high",
      title: "Improve offer quality, not pressure",
      action: "Prioritise useful extras that fit the guest's stated needs. Remove confusing conditions and keep every price and availability claim verified."
    });
    recommendations.push({
      priority: "medium",
      title: "Test one change at a time",
      action: "Compare conversion before and after a single change, using the same measurement window and currency. Keep the change only if staff-confirmed results improve."
    });
  } else if (scorePercent < 100) {
    recommendations.push({
      priority: "medium",
      title: "Recover the remaining benchmark gap",
      action: "Identify the offer categories with the most unresolved or lost enquiries, then improve clarity, availability checks and staff follow-up for those categories."
    });
    recommendations.push({
      priority: "medium",
      title: "Protect the guest experience",
      action: "Keep recommendations relevant and optional. Track cancellations, complaints and refunds alongside sales so conversion does not come at the expense of trust."
    });
  } else {
    recommendations.push({
      priority: "low",
      title: "Protect what is working",
      action: "Keep monitoring staff-confirmed sales, refunds and guest feedback. Recheck the benchmark periodically rather than assuming today's result will continue."
    });
  }

  return {
    status: "ready",
    enquiries,
    conversions,
    conversionRatePercent,
    targetConversionRatePercent,
    targetConversions,
    scorePercent,
    gapConversions,
    averageSaleMinor,
    estimatedRevenueGapMinor,
    pendingReviewCount,
    recommendations
  };
}

if (typeof module !== "undefined" && module.exports) module.exports = { analyzeRevenueOpportunity };
if (typeof window !== "undefined") window.VeyraRevenueIntelligence = { analyzeRevenueOpportunity };

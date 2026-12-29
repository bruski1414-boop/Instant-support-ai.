"use strict";

const DEFAULT_MINIMUM_SAMPLE_SIZE = 20;

function finiteNonNegative(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(label + " must be a finite non-negative number.");
  }
  return value;
}

function validatePeriod(period, label) {
  if (!period || typeof period !== "object" || Array.isArray(period)) {
    throw new TypeError(label + " period is required.");
  }
  const conversations = finiteNonNegative(period.conversations, label + ".conversations");
  const escalations = finiteNonNegative(period.escalations, label + ".escalations");
  const averageFirstResponseMinutes = finiteNonNegative(period.averageFirstResponseMinutes, label + ".averageFirstResponseMinutes");
  const averageResolutionMinutes = finiteNonNegative(period.averageResolutionMinutes, label + ".averageResolutionMinutes");
  if (!Number.isInteger(conversations) || !Number.isInteger(escalations) || escalations > conversations) {
    throw new TypeError(label + " counts must be integers and escalations cannot exceed conversations.");
  }
  return { conversations, escalations, averageFirstResponseMinutes, averageResolutionMinutes };
}

function percentChange(current, previous) {
  if (previous === 0) return current === 0 ? 0 : null;
  return ((current - previous) / previous) * 100;
}

function buildOpportunityInsights(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("An opportunity analysis input object is required.");
  }
  const periodDays = input.periodDays;
  if (!Number.isInteger(periodDays) || periodDays < 1 || periodDays > 366) {
    throw new TypeError("periodDays must be an integer between 1 and 366.");
  }
  const minimumSampleSize = input.minimumSampleSize === undefined
    ? DEFAULT_MINIMUM_SAMPLE_SIZE
    : input.minimumSampleSize;
  if (!Number.isInteger(minimumSampleSize) || minimumSampleSize < 1 || minimumSampleSize > 100000) {
    throw new TypeError("minimumSampleSize must be a positive integer no greater than 100000.");
  }

  const current = validatePeriod(input.current, "current");
  const previous = validatePeriod(input.previous, "previous");
  const insights = [];
  const enoughData = current.conversations >= minimumSampleSize && previous.conversations >= minimumSampleSize;

  if (!enoughData) {
    return {
      status: "insufficient_data",
      periodDays,
      minimumSampleSize,
      sample: { currentConversations: current.conversations, previousConversations: previous.conversations },
      insights,
      notice: "No operational findings were generated because one or both comparison periods are below the minimum sample size.",
    };
  }

  const currentEscalationRate = current.escalations / current.conversations;
  const previousEscalationRate = previous.escalations / previous.conversations;
  const escalationChange = percentChange(currentEscalationRate, previousEscalationRate);
  if (escalationChange !== null && Math.abs(escalationChange) >= 10) {
    insights.push({
      id: "escalation-rate-change",
      category: "service_quality",
      direction: escalationChange > 0 ? "increased" : "decreased",
      metric: "escalation_rate",
      currentValue: Number((currentEscalationRate * 100).toFixed(1)),
      previousValue: Number((previousEscalationRate * 100).toFixed(1)),
      unit: "percent",
      changePercent: Number(escalationChange.toFixed(1)),
      evidence: {
        current: { escalations: current.escalations, conversations: current.conversations },
        previous: { escalations: previous.escalations, conversations: previous.conversations },
      },
      confidence: "descriptive",
      limitation: "This is an observed change, not an explanation of its cause.",
      suggestedNextStep: "Review a sample of escalated conversations and check whether request mix or routing changed.",
    });
  }

  for (const metric of ["averageFirstResponseMinutes", "averageResolutionMinutes"]) {
    const change = percentChange(current[metric], previous[metric]);
    if (change !== null && Math.abs(change) >= 15) {
      const improved = change < 0;
      insights.push({
        id: metric === "averageFirstResponseMinutes" ? "first-response-time-change" : "resolution-time-change",
        category: "operational_efficiency",
        direction: improved ? "decreased" : "increased",
        metric,
        currentValue: Number(current[metric].toFixed(1)),
        previousValue: Number(previous[metric].toFixed(1)),
        unit: "minutes",
        changePercent: Number(change.toFixed(1)),
        evidence: {
          current: { conversations: current.conversations, averageMinutes: Number(current[metric].toFixed(1)) },
          previous: { conversations: previous.conversations, averageMinutes: Number(previous[metric].toFixed(1)) },
        },
        confidence: "descriptive",
        limitation: "An average can hide variation and does not establish why the change occurred.",
        suggestedNextStep: improved
          ? "Check whether the improvement is consistent across request categories and service periods."
          : "Review workload, staffing coverage and request categories before choosing an intervention.",
      });
    }
  }

  return {
    status: "analysed",
    periodDays,
    minimumSampleSize,
    sample: { currentConversations: current.conversations, previousConversations: previous.conversations },
    insights,
    notice: "Findings describe aggregate inputs only. They do not establish causation, financial impact or a guaranteed outcome.",
  };
}

module.exports = { DEFAULT_MINIMUM_SAMPLE_SIZE, buildOpportunityInsights };

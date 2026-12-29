"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildOpportunityInsights, DEFAULT_MINIMUM_SAMPLE_SIZE } = require("./opportunity-engine");

const current = {
  conversations: 100,
  escalations: 20,
  averageFirstResponseMinutes: 12,
  averageResolutionMinutes: 80,
};
const previous = {
  conversations: 100,
  escalations: 10,
  averageFirstResponseMinutes: 20,
  averageResolutionMinutes: 70,
};

test("default sample threshold is explicit and conservative", () => {
  assert.equal(DEFAULT_MINIMUM_SAMPLE_SIZE, 20);
});

test("generates evidence-backed descriptive findings for material changes", () => {
  const result = buildOpportunityInsights({ periodDays: 7, current, previous });
  assert.equal(result.status, "analysed");
  assert.deepEqual(result.insights.map((item) => item.id), [
    "escalation-rate-change",
    "first-response-time-change",
  ]);
  assert.equal(result.insights[0].currentValue, 20);
  assert.equal(result.insights[0].previousValue, 10);
  assert.equal(result.insights[0].confidence, "descriptive");
  assert.match(result.notice, /do not establish causation/);
});

test("suppresses findings when either comparison period is too small", () => {
  const result = buildOpportunityInsights({
    periodDays: 7,
    current: { ...current, conversations: 19, escalations: 2 },
    previous,
  });
  assert.equal(result.status, "insufficient_data");
  assert.deepEqual(result.insights, []);
});

test("does not divide by zero when a prior metric is zero", () => {
  const result = buildOpportunityInsights({
    periodDays: 7,
    current,
    previous: { ...previous, averageFirstResponseMinutes: 0 },
  });
  assert.equal(result.insights.some((item) => item.id === "first-response-time-change"), false);
});

test("ignores immaterial changes rather than producing noisy findings", () => {
  const stable = { ...current, escalations: 10, averageFirstResponseMinutes: 19, averageResolutionMinutes: 72 };
  const result = buildOpportunityInsights({ periodDays: 14, current: stable, previous });
  assert.deepEqual(result.insights, []);
});

test("rejects malformed periods, counts and thresholds", () => {
  assert.throws(() => buildOpportunityInsights(null), /input object is required/);
  assert.throws(() => buildOpportunityInsights({ periodDays: 0, current, previous }), /periodDays/);
  assert.throws(() => buildOpportunityInsights({ periodDays: 7, current: null, previous }), /current period is required/);
  assert.throws(() => buildOpportunityInsights({ periodDays: 7, current: { ...current, escalations: 101 }, previous }), /counts must be integers/);
  assert.throws(() => buildOpportunityInsights({ periodDays: 7, current, previous, minimumSampleSize: 0 }), /minimumSampleSize/);
});

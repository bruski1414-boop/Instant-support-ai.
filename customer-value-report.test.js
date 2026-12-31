"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildCustomerValueReport } = require("./customer-value-report");

const base = {
  periodDays: 30,
  baseline: { responseSampleCount: 110, resolutionSampleCount: 100, averageFirstResponseMinutes: 18, averageResolutionMinutes: 75 },
  current: { responseSampleCount: 130, resolutionSampleCount: 120, averageFirstResponseMinutes: 11, averageResolutionMinutes: 62 },
  evidenceRefs: ["report:baseline-2026-11", "report:current-2026-12"],
};

test("creates a traceable operational comparison without inventing financial value", () => {
  const report = buildCustomerValueReport(base);
  assert.equal(report.status, "evidence_attached");
  assert.equal(report.comparison.averageFirstResponseMinutes.changeMinutes, -7);
  assert.equal(report.comparison.averageFirstResponseMinutes.direction, "faster");
  assert.equal(report.estimatedLabourValue, null);
  assert.match(report.limitations[0], /does not establish/);
});

test("calculates labour value only from explicit customer-supplied inputs", () => {
  const report = buildCustomerValueReport({
    ...base, staffHoursSaved: 12.5, hourlyCost: 24, currency: "GBP",
  });
  assert.deepEqual(report.estimatedLabourValue, {
    amount: 300, currency: "GBP", basis: "customer_supplied_hours_and_hourly_cost",
  });
});

test("does not infer money from faster response or resolution times", () => {
  const report = buildCustomerValueReport(base);
  assert.equal(report.measuredStaffHoursSaved, null);
  assert.equal(report.estimatedLabourValue, null);
});

test("requires evidence references and valid comparison periods", () => {
  assert.throws(() => buildCustomerValueReport({ ...base, evidenceRefs: [] }), /evidenceRefs/);
  assert.throws(() => buildCustomerValueReport({ ...base, periodDays: 0 }), /periodDays/);
  assert.throws(() => buildCustomerValueReport({ ...base, baseline: { ...base.baseline, responseSampleCount: -1 } }), /non-negative/);
  assert.throws(() => buildCustomerValueReport({ ...base, current: { ...base.current, resolutionSampleCount: 0 } }), /at least one measured response/);
});

test("requires measured hours and a valid currency basis for monetary estimates", () => {
  assert.throws(() => buildCustomerValueReport({ ...base, hourlyCost: 20, currency: "GBP" }), /staffHoursSaved/);
  assert.throws(() => buildCustomerValueReport({ ...base, staffHoursSaved: 2, hourlyCost: 20 }), /supplied together/);
  assert.throws(() => buildCustomerValueReport({ ...base, staffHoursSaved: 2, hourlyCost: 20, currency: "gbp" }), /supplied together/);
  assert.throws(() => buildCustomerValueReport({ ...base, staffHoursSaved: -1 }), /non-negative/);
});

test("rejects malformed and duplicate evidence identifiers", () => {
  assert.throws(() => buildCustomerValueReport({ ...base, evidenceRefs: ["x", "x"] }), /evidenceRefs/);
});

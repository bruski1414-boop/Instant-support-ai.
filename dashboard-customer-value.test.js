"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const dashboard = fs.readFileSync(require("node:path").join(__dirname, "dashboard.html"), "utf8");

test("dashboard inline JavaScript parses", () => {
  const scripts = [...dashboard.matchAll(/<script(?:\\s[^>]*)?>([\\s\\S]*?)<\\/script>/gi)];
  assert.ok(scripts.length > 0, "dashboard should contain its application script");
  for (const [index, match] of scripts.entries()) {
    if (match[1].trim()) new vm.Script(match[1], { filename: "dashboard-inline-" + index + ".js" });
  }
});

test("customer value report is restricted to owner and admin navigation", () => {
  assert.match(dashboard, /data-panel="value" id="valueNav"/);
  assert.match(dashboard, /valueNav"\)\.classList\.toggle\("hidden",!\["owner","admin"\]\.includes\(currentRole\)\)/);
});

test("customer value report exposes period comparison and paginated evidence", () => {
  assert.match(dashboard, /\/api\/admin\/value-report\?days=/);
  assert.match(dashboard, /\/api\/admin\/value-report\/evidence\?days=/);
  assert.match(dashboard, /valueEvidencePeriod/);
  assert.match(dashboard, /valuePrevious/);
  assert.match(dashboard, /valueNext/);
  assert.match(dashboard, /Insufficient data/);
  assert.match(dashboard, /No averages have been invented/);
});

test("customer value report escapes source fields before rendering", () => {
  assert.match(dashboard, /safe\(String\(x\.evidenceId\)\.slice\(0,8\)\)/);
  assert.match(dashboard, /map\(x=>'<li>'\+safe\(x\)/);
});

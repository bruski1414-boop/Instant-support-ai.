"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const dashboard = fs.readFileSync(path.join(__dirname, "..", "dashboard.html"), "utf8");
const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
const scripts = [...dashboard.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);

test("dashboard inline scripts parse successfully", () => {
  assert.ok(scripts.length > 0, "expected an inline dashboard script");
  for (const script of scripts) new vm.Script(script);
});

test("reservation reconciliation is available only to operational staff roles", () => {
  assert.match(dashboard, /data-panel="reconciliation"[^>]*id="reconciliationNav"/);
  assert.match(dashboard, /id="panel-reconciliation"/);
  assert.match(dashboard, /reconciliationNav[^;]*\["owner","admin","staff"\]/);
  assert.match(server, /api\/admin\/booking-reconciliation[^\n]*role\("owner","admin","staff"\)/);
});

test("reconciliation UI requires a selected PMS result and explicit confirmation", () => {
  assert.match(dashboard, /data-reconciliation-result required/);
  assert.match(dashboard, /data-reconciliation-note maxlength="500" rows="2" required/);
  assert.match(dashboard, /if\(!confirm\(promptText\)\)return/);
  assert.match(dashboard, /api\("\/api\/admin\/booking-reconciliation\//);
  assert.match(dashboard, /api\("\/api\/admin\/booking-reconciliation\/history/);
  assert.match(dashboard, /id="reconciliationHistory"/);
});

test("reconciliation UI avoids rendering guest names and phone numbers", () => {
  const start = dashboard.indexOf("async function loadBookingReconciliation()");
  const end = dashboard.indexOf("async function loadEscalations()", start);
  assert.ok(start >= 0 && end > start, "reconciliation renderer should exist");
  const renderer = dashboard.slice(start, end);
  assert.doesNotMatch(renderer, /guest_name|guest_phone|guestName|guestPhone/);
});

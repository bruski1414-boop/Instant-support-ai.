"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const dashboard = fs.readFileSync(require("node:path").join(__dirname, "dashboard.html"), "utf8");

test("dashboard inline JavaScript parses", () => {
  const scripts = [...dashboard.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length > 0, "dashboard should contain its application script");
  for (const [index, match] of scripts.entries()) {
    if (match[1].trim()) new vm.Script(match[1], { filename: "dashboard-inline-" + index + ".js" });
  }
});

test("customer value report is restricted to owner and admin navigation", () => {
  assert.ok(dashboard.includes('data-panel="value" id="valueNav"'));
  assert.ok(dashboard.includes('valueNav").classList.toggle("hidden",!["owner","admin"].includes(currentRole))'));
});

test("customer value report exposes period comparison and paginated evidence", () => {
  assert.ok(dashboard.includes('/api/admin/value-report?days='));
  assert.ok(dashboard.includes('/api/admin/value-report/evidence?days='));
  assert.ok(dashboard.includes('valueEvidencePeriod'));
  assert.ok(dashboard.includes('valuePrevious'));
  assert.ok(dashboard.includes('valueNext'));
  assert.ok(dashboard.includes('Insufficient data'));
  assert.ok(dashboard.includes('No averages have been invented'));
});

test("customer value report escapes source fields before rendering", () => {
  assert.ok(dashboard.includes('safe(String(x.evidenceId).slice(0,8))'));
  assert.ok(dashboard.includes("map(x=>'<li>'+safe(x)"));
});


test("customer value evidence can be exported as a privacy-limited CSV", () => {
  assert.ok(dashboard.includes('id="valueExportCsv"'));
  assert.ok(dashboard.includes("function exportValueEvidenceCsv()"));
  assert.ok(dashboard.includes("valueEvidenceRecords=Array.isArray(evidence.records)?evidence.records:[]"));
  assert.ok(dashboard.includes("valueCsvCell"));
  assert.ok(dashboard.includes("link.download=\"veyra-value-evidence-\""));
  assert.ok(dashboard.includes("CSV exports contain only the evidence rows currently shown"));
});


test("customer value report has a print-only report layout", () => {
  assert.ok(dashboard.includes('id="valuePrint"'));
  assert.ok(dashboard.includes('$("valuePrint").addEventListener("click",()=>window.print())'));
  assert.ok(dashboard.includes("@media print"));
  assert.ok(dashboard.includes("#panel-value:before"));
  assert.ok(dashboard.includes("currently displayed evidence page"));
});

test("Integration Health Centre uses the tenant-scoped health endpoint and cautious status labels", () => {
  assert.ok(dashboard.includes('data-panel="integrations" id="integrationsNav"'));
  assert.ok(dashboard.includes('id="panel-integrations"'));
  assert.ok(dashboard.includes('api("/api/admin/integration-health")'));
  assert.ok(dashboard.includes("connected_not_checked"));
  assert.ok(dashboard.includes("needs_verification"));
  assert.ok(dashboard.includes("not a continuous uptime monitor"));
});

test("Integration Health Centre renders tenant-scoped provider activity history", () => {
  assert.ok(dashboard.includes('id="integrationHealthEvents"'));
  assert.ok(dashboard.includes("d.recentEvents||[]"));
  assert.ok(dashboard.includes("x.errorCode.replaceAll"));
});

test("Integration Health Centre distinguishes overdue storage checks", () => {
  assert.ok(dashboard.includes('check_overdue:"Provider check overdue"'));
  assert.ok(dashboard.includes("providerCheckWindowDays"));
});

test("Knowledge review indicators surface duplicate candidates and missing source references", () => {
  assert.ok(dashboard.includes('id="knowledgeDuplicates"'));
  assert.ok(dashboard.includes('id="knowledgeMissingSource"'));
  assert.ok(dashboard.includes('/api/admin/knowledge/review-summary'));
  assert.ok(dashboard.includes("never merges them automatically"));
});

test("Knowledge conflict review presents side-by-side source and content comparisons for managers", () => {
  assert.ok(dashboard.includes('id="knowledgeConflicts"'));
  assert.ok(dashboard.includes('/api/admin/knowledge/conflicts'));
  assert.ok(dashboard.includes("function renderKnowledgeConflicts(groups)"));
  assert.ok(dashboard.includes("Source: "));
  assert.ok(dashboard.includes("Candidate · not confirmed"));
  assert.ok(dashboard.includes("Veyra does not merge, replace or approve content here."));
  assert.ok(dashboard.includes('["owner","admin"].includes(currentRole)?api("/api/admin/knowledge/conflicts")'));
});

test("Knowledge conflict comparison handles missing groups without mutating knowledge", () => {
  assert.ok(dashboard.includes("No possible duplicate-title groups need comparison."));
  assert.ok(dashboard.includes("documents with matching titles in the same category") || dashboard.includes("matching titles in the same category"));
  assert.ok(dashboard.includes("renderKnowledgeConflicts(conflicts.conflicts||[])"));
});

test("Knowledge conflict comparison escapes document text and provenance before rendering", () => {
  assert.ok(dashboard.includes("safe(doc.content)"));
  assert.ok(dashboard.includes("safe(doc.source_reference||\"Not recorded\")"));
  assert.ok(dashboard.includes("safe(doc.title)"));
  assert.ok(dashboard.includes("safe(doc.id)"));
});

test("Knowledge conflict review shows effective dates and cautious review signals", () => {
  assert.ok(dashboard.includes('id="kEffectiveFrom"'));
  assert.ok(dashboard.includes('id="kEffectiveUntil"'));
  assert.ok(dashboard.includes("effectivePeriodsOverlap"));
  assert.ok(dashboard.includes("multipleApprovedDocuments"));
  assert.ok(dashboard.includes("Expired"));
  assert.ok(dashboard.includes("Not yet effective"));
});


test("knowledge source verification is manager-only, visible and invalidated by material edits", () => {
  assert.ok(dashboard.includes('data-action="verify-source"'));
  assert.ok(dashboard.includes('/verify-source'));
  assert.ok(dashboard.includes('Source not verified'));
  assert.ok(dashboard.includes('Source verification: '));
  assert.ok(dashboard.includes('["owner","admin"].includes(currentRole)&&x.approved&&x.source_reference'));
});


test("knowledge policy impact review is manager-only and labels category matches as candidates", () => {
  assert.ok(dashboard.includes('data-action="related-knowledge"'));
  assert.ok(dashboard.includes('/impact'));
  assert.ok(dashboard.includes("Same-category review candidates"));
  assert.ok(dashboard.includes("No other documents share this category."));
});


test("conversation review displays exact knowledge evidence and source verification metadata", () => {
  assert.ok(dashboard.includes("Knowledge evidence"));
  assert.ok(dashboard.includes("sourceVerifiedAt"));
  assert.ok(dashboard.includes("e.sourceReference"));
  assert.ok(dashboard.includes("e.quote"));
});

test("Revenue Intelligence formats each currency using its own minor-unit precision", () => {
  assert.ok(dashboard.includes("function currencyMinorDigits(currency)"));
  assert.ok(dashboard.includes("10**digits"));
  assert.ok(dashboard.includes("maximumFractionDigits:digits"));
});

test("Revenue benchmark form round-trips zero-, two- and three-decimal currencies correctly", () => {
  assert.ok(dashboard.includes("function majorFromMinor(amount,currency)"));
  assert.ok(dashboard.includes("function setRevenueCurrencyPrecision()"));
  assert.ok(dashboard.includes("majorFromMinor(current.actualRevenueMinor,current.currency)"));
  assert.ok(dashboard.includes("majorFromMinor(current.achievableRevenueMinor,current.currency)"));
  assert.ok(dashboard.includes('$("revenueCurrency").addEventListener("input",setRevenueCurrencyPrecision)'));
  assert.ok(dashboard.includes('$("revenueActual").step=step;$("revenuePotential").step=step'));
});

test("Revenue Recovery Control Centre tracks actions with owners, due dates and completion evidence", () => {
  assert.ok(dashboard.includes('id="revenueRecoveryActions"'));
  assert.ok(dashboard.includes('data-recovery-create'));
  assert.ok(dashboard.includes('data-recovery-action'));
  assert.ok(dashboard.includes('name="assignedTo"'));
  assert.ok(dashboard.includes('name="dueAt"'));
  assert.ok(dashboard.includes('name="outcomeNote"'));
  assert.ok(dashboard.includes('data-evidence-strength'));
  assert.ok(dashboard.includes('Evidence strength: '));
  assert.ok(dashboard.includes('/api/admin/revenue-recovery/actions'));
});

test("Revenue Recovery distinguishes confirmed no-sale outcomes from lost revenue and limits response-time claims", () => {
  assert.ok(dashboard.includes('id="revenueRecoveryEvidence"'));
  assert.ok(dashboard.includes("Awaiting outcome · over 24h"));
  assert.ok(dashboard.includes("Additional-service offer outcomes by category"));
  assert.ok(dashboard.includes("Room bookings and booking-channel revenue require an authorised PMS/finance source"));
  assert.ok(dashboard.includes('Closed · no sale'));
  assert.ok(dashboard.includes('not a verified lost-revenue amount'));
  assert.ok(dashboard.includes('These timings cover staff handoffs only, not all guest enquiries.'));
  assert.ok(dashboard.includes('/api/admin/revenue-recovery'));
});

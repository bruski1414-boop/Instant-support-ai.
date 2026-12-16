const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("new knowledge documents are always saved pending manager review", () => {
  const dashboard = fs.readFileSync(path.join(__dirname, "..", "dashboard.html"), "utf8");
  const submitHandler = dashboard.match(/\$\("knowledgeForm"\)\.addEventListener\("submit",[\s\S]*?\n/);
  assert.ok(submitHandler, "knowledge form submit handler exists");
  assert.match(submitHandler[0], /approved:false/);
  assert.doesNotMatch(dashboard, /id="kApproved"/);
  assert.match(dashboard, /New documents are always saved as pending review/);
});

test("approval requires an explicit manager confirmation after reviewing source and facts", () => {
  const dashboard = fs.readFileSync(path.join(__dirname, "..", "dashboard.html"), "utf8");
  assert.match(dashboard, /Approve this saved document for guest answers\?/);
  assert.match(dashboard, /checked the source, verified every fact and condition/);
  assert.match(dashboard, /if\(approving&&!confirm\(/);
  assert.match(dashboard, /approved:approving/);
});

test("edited approved knowledge is presented as requiring a fresh review", () => {
  const dashboard = fs.readFileSync(path.join(__dirname, "..", "dashboard.html"), "utf8");
  assert.match(dashboard, /Mark reviewed & approve/);
  assert.match(dashboard, /state\.overdue\|\|!x\.approved/);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRoleGuard, VALID_ROLES } = require("./authorization");

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("role guard allows an authenticated actor with an allowed role", () => {
  const guard = createRoleGuard("owner", "admin");
  const req = { actor: { user_id: "user-a", organization_id: "tenant-a", role: "admin" } };
  const res = responseRecorder();
  let continued = false;
  guard(req, res, () => { continued = true; });
  assert.equal(continued, true);
  assert.equal(res.statusCode, 200);
});

test("role guard denies unauthenticated or incomplete actor context", () => {
  const guard = createRoleGuard("owner");
  for (const actor of [undefined, {}, { user_id: "user-a", role: "owner" }]) {
    const res = responseRecorder();
    let continued = false;
    guard({ actor }, res, () => { continued = true; });
    assert.equal(continued, false);
    assert.equal(res.statusCode, 401);
  }
});

test("role guard denies authenticated users without the required role", () => {
  const guard = createRoleGuard("owner", "admin");
  const res = responseRecorder();
  let continued = false;
  guard({ actor: { user_id: "staff-a", organization_id: "tenant-a", role: "staff" } }, res, () => { continued = true; });
  assert.equal(continued, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, "Insufficient permissions.");
});

test("role guard rejects empty or unknown role policies at construction", () => {
  assert.throws(() => createRoleGuard(), /At least one valid Veyra role/);
  assert.throws(() => createRoleGuard("superuser"), /At least one valid Veyra role/);
  assert.throws(() => createRoleGuard("owner", null), /At least one valid Veyra role/);
});

test("role catalogue contains only the four application roles", () => {
  assert.deepEqual([...VALID_ROLES].sort(), ["admin", "owner", "staff", "viewer"]);
});

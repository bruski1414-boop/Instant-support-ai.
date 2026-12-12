"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createDisablePaymentConnectionHandler } = require("../payment-connection-disable-endpoint");

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function setup({ configured = true, failAudit = false } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.startsWith("UPDATE organization_payment_connections")) {
        return { rowCount: configured ? 1 : 0, rows: configured ? [{ organization_id: "hotel-a" }] : [] };
      }
      if (sql.startsWith("INSERT INTO audit_logs") && failAudit) throw new Error("audit unavailable");
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  const db = { async connect() { return client; } };
  return { handler: createDisablePaymentConnectionHandler({ db }), calls, wasReleased: () => released };
}

test("disables only the actor hotel's payment connection and writes an audit record", async () => {
  const { handler, calls, wasReleased } = setup();
  const res = response();
  await handler({ actor: { organization_id: "hotel-a", user_id: "user-a" } }, res, error => { throw error; });
  assert.deepEqual(res.body, { disabled: true, status: "disabled" });
  assert.deepEqual(calls[0], { sql: "BEGIN", values: undefined });
  assert.equal(calls[1].values[0], "hotel-a");
  assert.match(calls[1].sql, /WHERE organization_id=\$1 RETURNING organization_id/);
  assert.equal(calls[2].values[0], "hotel-a");
  assert.equal(calls[2].values[1], "user-a");
  assert.match(calls[2].sql, /payment_connection\.disabled/);
  assert.equal(calls.at(-1).sql, "COMMIT");
  assert.equal(wasReleased(), true);
});

test("returns not found when the hotel has no payment connection", async () => {
  const { handler, calls, wasReleased } = setup({ configured: false });
  const res = response();
  await handler({ actor: { organization_id: "hotel-a", user_id: "user-a" } }, res, error => { throw error; });
  assert.equal(res.statusCode, 404);
  assert.equal(calls.at(-1).sql, "COMMIT");
  assert.equal(wasReleased(), true);
});

test("rolls back disabling if the audit record cannot be written", async () => {
  const { handler, calls, wasReleased } = setup({ failAudit: true });
  const res = response();
  let forwarded;
  await handler({ actor: { organization_id: "hotel-a", user_id: "user-a" } }, res, error => { forwarded = error; });
  assert.equal(forwarded.message, "audit unavailable");
  assert.equal(calls.at(-1).sql, "ROLLBACK");
  assert.equal(wasReleased(), true);
});

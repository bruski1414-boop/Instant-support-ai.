"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { loadPaymentConnectionByEndpointToken } = require("../payment-credential-vault");

test("endpoint-token lookup stores only a hash and derives tenant/provider from the row", async () => {
  const token = "A".repeat(43);
  const expectedHash = crypto.createHash("sha256").update(token).digest("hex");
  let queryArgs;
  const result = await loadPaymentConnectionByEndpointToken({
    endpointToken: token,
    vault: { configured: true, decrypt: value => value === "ciphertext" ? "provider-secret-value" : null },
    db: {
      async query(sql, params) {
        assert.match(sql, /webhook_endpoint_token_hash = \$1/);
        assert.match(sql, /status = 'connected'/);
        queryArgs = params;
        return { rows: [{
          organization_id: "hotel-tenant-1",
          provider: "testpay",
          encrypted_webhook_secret: "ciphertext",
        }] };
      },
    },
  });
  assert.deepEqual(queryArgs, [expectedHash]);
  assert.equal(queryArgs.includes(token), false);
  assert.deepEqual(result, {
    organizationId: "hotel-tenant-1",
    provider: "testpay",
    secret: "provider-secret-value",
  });
});

test("unknown, disabled, malformed and undecryptable webhook connections fail closed", async () => {
  const base = {
    endpointToken: "B".repeat(43),
    vault: { configured: true, decrypt: () => "secret-that-is-long-enough" },
    db: { async query() { return { rows: [] }; } },
  };
  assert.equal(await loadPaymentConnectionByEndpointToken(base), null);
  assert.equal(await loadPaymentConnectionByEndpointToken({ ...base, endpointToken: "short" }), null);
  assert.equal(await loadPaymentConnectionByEndpointToken({ ...base, vault: { configured: false, decrypt() {} } }), null);
  assert.equal(await loadPaymentConnectionByEndpointToken({
    ...base,
    db: { async query() { return { rows: [{ organization_id: "tenant", provider: "bad provider", encrypted_webhook_secret: "cipher" }] }; } },
  }), null);
  assert.equal(await loadPaymentConnectionByEndpointToken({
    ...base,
    vault: { configured: true, decrypt() { throw new Error("decrypt failed"); } },
    db: { async query() { return { rows: [{ organization_id: "tenant", provider: "testpay", encrypted_webhook_secret: "cipher" }] }; } },
  }), null);
  assert.equal(await loadPaymentConnectionByEndpointToken({
    ...base,
    vault: { configured: true, decrypt: () => "short" },
    db: { async query() { return { rows: [{ organization_id: "tenant", provider: "testpay", encrypted_webhook_secret: "cipher" }] }; } },
  }), null);
});

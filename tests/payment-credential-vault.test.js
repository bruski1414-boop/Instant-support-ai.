"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPaymentCredentialVault } = require("../payment-credential-vault");

test("payment credential vault encrypts and decrypts only a valid webhook secret", () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  const vault = createPaymentCredentialVault(key);
  const encrypted = vault.encrypt({ webhookSecret: "provider-secret-value-123456" });
  assert.equal(typeof encrypted, "string");
  assert.equal(encrypted.includes("provider-secret-value-123456"), false);
  assert.deepEqual(vault.decrypt(encrypted), { webhookSecret: "provider-secret-value-123456" });
});

test("payment credential vault rejects weak or incomplete secrets", () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  const vault = createPaymentCredentialVault(key);
  assert.throws(() => vault.encrypt({ webhookSecret: "short" }), /valid provider webhook secret/);
  assert.throws(() => vault.encrypt({ token: "x".repeat(32) }), /valid provider webhook secret/);
  assert.throws(() => createPaymentCredentialVault().decrypt("invalid"), /encryption key is unavailable/);
});

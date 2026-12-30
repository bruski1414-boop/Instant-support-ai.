"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPmsCredentialVault, validateCredentials } = require("../pms-credential-vault");

test("PMS credential vault encrypts credentials and decrypts only with the same key", () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  const vault = createPmsCredentialVault(key);
  const credentials = { clientId: "test-client", clientSecret: "private-secret", propertyCode: "HOTEL01" };
  const encrypted = vault.encrypt(credentials);
  assert.equal(vault.configured, true);
  assert.notEqual(encrypted, JSON.stringify(credentials));
  assert.equal(encrypted.includes("private-secret"), false);
  assert.deepEqual(vault.decrypt(encrypted), credentials);
  const otherVault = createPmsCredentialVault(Buffer.alloc(32, 8).toString("base64"));
  assert.throws(() => otherVault.decrypt(encrypted));
});

test("PMS credential vault refuses missing keys and unsupported credential fields", () => {
  const unavailable = createPmsCredentialVault("");
  assert.equal(unavailable.configured, false);
  assert.throws(() => unavailable.encrypt({ clientSecret: "secret" }), /PMS_CREDENTIAL_ENCRYPTION_KEY/);
  assert.throws(() => validateCredentials({ nested: { token: "secret" } }), /unsupported field/);
  assert.throws(() => validateCredentials({ "bad-key": "secret" }), /unsupported field/);
  assert.throws(() => validateCredentials({ clientSecret: "x".repeat(5000) }), /unsupported field/);
  assert.throws(() => validateCredentials({ clientSecret: "x".repeat(13000) }), /12 KB limit/);
});

test("PMS credential validation rejects accessors, custom prototypes and unsafe keys", () => {
  let getterCalled = false;
  const withGetter = {};
  Object.defineProperty(withGetter, "clientSecret", {
    enumerable: true,
    get() { getterCalled = true; return "secret"; },
  });
  assert.throws(() => validateCredentials(withGetter), /unsupported field/);
  assert.equal(getterCalled, false);
  assert.throws(() => validateCredentials(Object.create({ inherited: "secret" })), /plain object/);
  assert.throws(() => validateCredentials({ toJSON: "override" }), /unsupported field/);
  assert.throws(() => validateCredentials({ constructor: "unsafe" }), /unsupported field/);
  assert.throws(() => validateCredentials({ token: Number.POSITIVE_INFINITY }), /unsupported field/);
  const symbolKeyed = { token: "safe" };
  symbolKeyed[Symbol("hidden")] = "secret";
  assert.throws(() => validateCredentials(symbolKeyed), /unsupported field/);
});

test("PMS credential validation returns a clean copy without changing the caller object", () => {
  const input = Object.freeze({ clientId: "hotel-client", enabled: true });
  const normalized = validateCredentials(input);
  assert.deepEqual(normalized, { clientId: "hotel-client", enabled: true });
  assert.notEqual(normalized, input);
  assert.equal(Object.getPrototypeOf(normalized), Object.prototype);
});


test("PMS credential vault rejects malformed base64 encryption keys", () => {
  const validKey = Buffer.alloc(32, 7).toString("base64");
  for (const malformedKey of [
    validKey + "!!!!",
    validKey.replace(/=$/, "=="),
    " " + validKey,
    validKey + "\n"
  ]) {
    const vault = createPmsCredentialVault(malformedKey);
    assert.equal(vault.configured, false);
    assert.throws(() => vault.encrypt({ clientSecret: "secret" }), /PMS_CREDENTIAL_ENCRYPTION_KEY/);
  }
});


test("PMS credential vault rejects malformed encrypted token segments before decryption", () => {
  const vault = createPmsCredentialVault(Buffer.alloc(32, 7).toString("base64"));
  const valid = vault.encrypt({ clientSecret: "secret" }).split(".");
  const malformed = [
    "not-a-token",
    [valid[0] + "!", valid[1], valid[2]].join("."),
    [valid[0], valid[1] + "=", valid[2]].join("."),
    [Buffer.alloc(11).toString("base64url"), valid[1], valid[2]].join("."),
    [valid[0], Buffer.alloc(15).toString("base64url"), valid[2]].join("."),
    [valid[0], valid[1], ""].join(".")
  ];
  for (const token of malformed) {
    assert.throws(() => vault.decrypt(token));
  }
});

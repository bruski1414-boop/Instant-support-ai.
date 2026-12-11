"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  createPaymentWebhookSecretVault,
  createPaymentWebhookConnection,
  resolvePaymentWebhookConnection,
  revokePaymentWebhookConnection,
} = require("../payment-connection-vault");

function fixture() {
  const state = { row: null, queries: 0 };
  const db = {
    async query(sql, params) {
      state.queries += 1;
      if (sql.includes("INSERT INTO payment_webhook_connections")) {
        state.row = {
          organization_id: params[0],
          provider: params[1],
          endpoint_token_sha256: params[2],
          encrypted_secret: params[3],
          status: "active",
        };
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("SELECT organization_id, provider, encrypted_secret")) {
        return state.row && state.row.status === "active" &&
          state.row.endpoint_token_sha256 === params[0]
          ? { rowCount: 1, rows: [state.row] }
          : { rowCount: 0, rows: [] };
      }
      if (sql.includes("UPDATE payment_webhook_connections")) {
        if (state.row && state.row.organization_id === params[0] &&
            state.row.provider === params[1] && state.row.status === "active") {
          state.row.status = "revoked";
          state.row.encrypted_secret = "";
          return { rowCount: 1, rows: [{}] };
        }
        return { rowCount: 0, rows: [] };
      }
      throw new Error("Unexpected SQL in test fixture.");
    },
  };
  const vault = {
    configured: true,
    encrypt(value) { return "sealed:" + JSON.stringify(value); },
    decrypt(value) {
      if (!value.startsWith("sealed:")) throw new Error("Invalid test ciphertext.");
      return JSON.parse(value.slice("sealed:".length));
    },
  };
  return { db, vault, state };
}

test("stores only an endpoint-token hash and encrypted signing secret", async () => {
  const { db, vault, state } = fixture();
  const connection = await createPaymentWebhookConnection(db, vault, {
    organizationId: "hotel-a",
    provider: "testpay",
    secret: "a-long-test-webhook-secret",
  });
  assert.match(connection.endpointToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(state.row.endpoint_token_sha256,
    crypto.createHash("sha256").update(connection.endpointToken).digest("hex"));
  assert.equal(state.row.endpoint_token_sha256.includes(connection.endpointToken), false);
  assert.equal(state.row.encrypted_secret.includes("a-long-test-webhook-secret"), false);
  assert.deepEqual(
    await resolvePaymentWebhookConnection(db, vault, connection.endpointToken),
    { organizationId: "hotel-a", provider: "testpay", secret: "a-long-test-webhook-secret" },
  );
});

test("rejects malformed endpoint tokens without querying the database", async () => {
  const { db, vault, state } = fixture();
  assert.equal(await resolvePaymentWebhookConnection(db, vault, "not-a-token"), null);
  assert.equal(state.queries, 0);
});

test("rotating a hotel provider connection invalidates its previous endpoint token", async () => {
  const { db, vault } = fixture();
  const first = await createPaymentWebhookConnection(db, vault, {
    organizationId: "hotel-a", provider: "testpay", secret: "first-long-secret-value",
  });
  const second = await createPaymentWebhookConnection(db, vault, {
    organizationId: "hotel-a", provider: "testpay", secret: "second-long-secret-value",
  });
  assert.equal(await resolvePaymentWebhookConnection(db, vault, first.endpointToken), null);
  assert.deepEqual(
    await resolvePaymentWebhookConnection(db, vault, second.endpointToken),
    { organizationId: "hotel-a", provider: "testpay", secret: "second-long-secret-value" },
  );
});

test("revocation disables resolution and clears stored encrypted secret", async () => {
  const { db, vault, state } = fixture();
  const connection = await createPaymentWebhookConnection(db, vault, {
    organizationId: "hotel-a", provider: "testpay", secret: "a-long-test-webhook-secret",
  });
  assert.equal(await revokePaymentWebhookConnection(db, "hotel-a", "testpay"), true);
  assert.equal(state.row.encrypted_secret, "");
  assert.equal(await resolvePaymentWebhookConnection(db, vault, connection.endpointToken), null);
  assert.equal(await revokePaymentWebhookConnection(db, "hotel-a", "testpay"), false);
});

test("fails closed when encryption is unavailable or connection input is invalid", async () => {
  const { db, vault } = fixture();
  await assert.rejects(
    () => createPaymentWebhookConnection(db, { ...vault, configured: false }, {
      organizationId: "hotel-a", provider: "testpay", secret: "a-long-test-webhook-secret",
    }),
    /encryption is not configured/,
  );
  await assert.rejects(
    () => createPaymentWebhookConnection(db, vault, {
      organizationId: "hotel-a", provider: "testpay", secret: "short",
    }),
    /valid hotel, provider and webhook signing secret/,
  );
});

test("uses a dedicated authenticated-encryption key for payment webhook secrets", () => {
  const key = crypto.randomBytes(32).toString("base64");
  const vault = createPaymentWebhookSecretVault(key);
  const plaintext = { webhookSecret: "a-long-webhook-signing-secret" };
  const encrypted = vault.encrypt(plaintext);
  assert.equal(encrypted.includes(plaintext.webhookSecret), false);
  assert.deepEqual(vault.decrypt(encrypted), plaintext);
  const parts = encrypted.split(".");
  parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  assert.throws(() => vault.decrypt(parts.join(".")));
});

test("dedicated payment encryption fails closed without a valid key", () => {
  const vault = createPaymentWebhookSecretVault("");
  assert.equal(vault.configured, false);
  assert.throws(
    () => vault.encrypt({ webhookSecret: "a-long-webhook-signing-secret" }),
    /PAYMENT_WEBHOOK_ENCRYPTION_KEY/,
  );
});

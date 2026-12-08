"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createTokenCipher } = require("../storage-security");
const { createStorageTokenManager } = require("../storage-token-manager");

function sharedDatabase(initialTokens) {
  const cipher = createTokenCipher(crypto.randomBytes(32).toString("base64"));
  const state = {
    encrypted: cipher.encrypt(initialTokens),
    status: "connected",
    refreshWrites: 0,
  };
  let lockTail = Promise.resolve();

  function queryState(sql, params = []) {
    if (sql.startsWith("SELECT encrypted_tokens")) {
      return state.status === "connected"
        ? { rowCount: 1, rows: [{ encrypted_tokens: state.encrypted }] }
        : { rowCount: 0, rows: [] };
    }
    throw new Error("Unexpected pool query: " + sql);
  }

  const db = {
    async query(sql, params) {
      return queryState(sql, params);
    },
    async connect() {
      let releaseLock;
      let inTransaction = false;
      return {
        async query(sql, params = []) {
          if (sql === "BEGIN") {
            inTransaction = true;
            return { rowCount: 0, rows: [] };
          }
          if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
            const previous = lockTail;
            let release;
            lockTail = new Promise(resolve => { release = resolve; });
            await previous;
            releaseLock = release;
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes("FOR UPDATE")) {
            return state.status === "connected"
              ? { rowCount: 1, rows: [{ encrypted_tokens: state.encrypted }] }
              : { rowCount: 0, rows: [] };
          }
          if (sql.startsWith("UPDATE storage_connections SET encrypted_tokens")) {
            if (state.status !== "connected") return { rowCount: 0, rows: [] };
            state.encrypted = params[0];
            state.refreshWrites += 1;
            return { rowCount: 1, rows: [{ provider: params[2] }] };
          }
          if (sql === "COMMIT" || sql === "ROLLBACK") {
            inTransaction = false;
            releaseLock?.();
            releaseLock = null;
            return { rowCount: 0, rows: [] };
          }
          throw new Error("Unexpected transaction query: " + sql);
        },
        release() {
          if (inTransaction) {
            releaseLock?.();
            releaseLock = null;
          }
        },
      };
    },
  };
  return { db, state, cipher };
}

function config(fetchImpl) {
  return {
    db: null,
    encryptionKey: null,
    fetchImpl,
    providers: {
      google: {
        tokenUrl: "https://oauth2.googleapis.com/token",
        clientId: () => "test-client",
        clientSecret: () => "test-secret",
      },
    },
  };
}

test("two independent workers serialize an expired token refresh and persist rotation once", async () => {
  const fixture = sharedDatabase({
    access_token: "expired-access",
    refresh_token: "one-time-refresh-token",
    expires_at: Date.now() - 1000,
  });
  let refreshCalls = 0;
  const fetchImpl = async (url, options) => {
    assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.match(String(options.body), /refresh_token=one-time-refresh-token/);
    refreshCalls += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    return new Response(JSON.stringify({
      access_token: "fresh-access",
      refresh_token: "rotated-refresh-token",
      expires_in: 3600,
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const options = config(fetchImpl);
  options.db = fixture.db;
  options.encryptionKey = fixture.cipherKey || "";
  // Use the same key that encrypted the fixture.
  options.encryptionKey = fixture.key;
  const managerA = createStorageTokenManager(options);
  const managerB = createStorageTokenManager(options);

  const [tokenA, tokenB] = await Promise.all([
    managerA.accessToken("hotel-alpha", "google"),
    managerB.accessToken("hotel-alpha", "google"),
  ]);

  assert.equal(tokenA, "fresh-access");
  assert.equal(tokenB, "fresh-access");
  assert.equal(refreshCalls, 1);
  assert.equal(fixture.state.refreshWrites, 1);
  const saved = fixture.cipher.decrypt(fixture.state.encrypted);
  assert.equal(saved.access_token, "fresh-access");
  assert.equal(saved.refresh_token, "rotated-refresh-token");
  assert.ok(saved.expires_at > Date.now());
});

test("a disconnected provider cannot be refreshed after the tenant lock is acquired", async () => {
  const fixture = sharedDatabase({
    access_token: "expired-access",
    refresh_token: "refresh-token",
    expires_at: Date.now() - 1000,
  });
  const originalConnect = fixture.db.connect;
  fixture.db.connect = async () => {
    const client = await originalConnect();
    const originalQuery = client.query.bind(client);
    client.query = async (sql, params) => {
      if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
        const result = await originalQuery(sql, params);
        fixture.state.status = "disconnected";
        return result;
      }
      return originalQuery(sql, params);
    };
    return client;
  };
  let refreshCalls = 0;
  const options = config(async () => {
    refreshCalls += 1;
    return new Response(JSON.stringify({ access_token: "should-not-exist" }), { status: 200 });
  });
  options.db = fixture.db;
  options.encryptionKey = fixture.cipher.keyText;
  const manager = createStorageTokenManager(options);
  await assert.rejects(
    manager.accessToken("hotel-alpha", "google"),
    /connected storage source is unavailable/,
  );
  assert.equal(refreshCalls, 0);
});

test("failed provider refresh rolls back without overwriting encrypted credentials", async () => {
  const fixture = sharedDatabase({
    access_token: "expired-access",
    refresh_token: "invalid-refresh-token",
    expires_at: Date.now() - 1000,
  });
  const original = fixture.state.encrypted;
  const options = config(async () =>
    new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
  );
  options.db = fixture.db;
  options.encryptionKey = fixture.cipher.keyText;
  const manager = createStorageTokenManager(options);
  await assert.rejects(
    manager.accessToken("hotel-alpha", "google"),
    /authorization must be renewed/,
  );
  assert.equal(fixture.state.encrypted, original);
  assert.equal(fixture.state.refreshWrites, 0);
});

test("an already-valid token is returned without a refresh transaction", async () => {
  const fixture = sharedDatabase({
    access_token: "still-valid",
    refresh_token: "refresh-token",
    expires_at: Date.now() + 3600000,
  });
  const options = config(async () => {
    throw new Error("Provider should not be called");
  });
  options.db = fixture.db;
  options.encryptionKey = fixture.cipher.keyText;
  const manager = createStorageTokenManager(options);
  assert.equal(await manager.accessToken("hotel-alpha", "google"), "still-valid");
});

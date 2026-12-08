"use strict";

const { createTokenCipher } = require("./storage-security");

function createStorageTokenManager({
  db,
  providers,
  encryptionKey = process.env.STORAGE_TOKEN_ENCRYPTION_KEY || "",
  fetchImpl = globalThis.fetch,
}) {
  if (!db || typeof db.query !== "function" || typeof db.connect !== "function") {
    throw new Error("A database pool is required for storage token management.");
  }
  if (!providers || typeof providers !== "object" || typeof fetchImpl !== "function") {
    throw new Error("Storage token provider configuration is incomplete.");
  }

  const cipher = createTokenCipher(encryptionKey);
  const pending = new Map();

  async function accessToken(organizationId, provider) {
    if (typeof organizationId !== "string" || !organizationId ||
        !Object.prototype.hasOwnProperty.call(providers, provider)) {
      throw new Error("Hotel storage authorization context is incomplete.");
    }

    const current = await db.query(
      "SELECT encrypted_tokens FROM storage_connections WHERE organization_id=$1 AND provider=$2 AND status='connected'",
      [organizationId, provider],
    );
    if (!current.rowCount) throw new Error("The hotel's connected storage source is unavailable.");
    const currentTokens = cipher.decrypt(current.rows[0].encrypted_tokens);
    if (typeof currentTokens.access_token !== "string" || !currentTokens.access_token) {
      throw new Error("Storage authorization must be renewed.");
    }
    if (Number(currentTokens.expires_at) > Date.now() + 60000) return currentTokens.access_token;

    const key = organizationId + ":" + provider;
    const inFlight = pending.get(key);
    if (inFlight) return inFlight;

    const refresh = (async () => {
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        // The same tenant/provider lock is used by disconnect and OAuth reconnect.
        // This serializes refreshes across server processes, not just within one worker.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
          [organizationId, "storage:" + provider],
        );
        const locked = await client.query(
          "SELECT encrypted_tokens FROM storage_connections WHERE organization_id=$1 AND provider=$2 AND status='connected' FOR UPDATE",
          [organizationId, provider],
        );
        if (!locked.rowCount) throw new Error("The hotel's connected storage source is unavailable.");
        const tokens = cipher.decrypt(locked.rows[0].encrypted_tokens);
        if (typeof tokens.access_token !== "string" || !tokens.access_token) {
          throw new Error("Storage authorization must be renewed.");
        }
        // Another worker may have completed the refresh while this worker waited.
        if (Number(tokens.expires_at) > Date.now() + 60000) {
          await client.query("COMMIT");
          return tokens.access_token;
        }
        if (typeof tokens.refresh_token !== "string" || !tokens.refresh_token) {
          throw new Error("Storage authorization must be renewed. Reconnect the account.");
        }
        const config = providers[provider];
        const clientId = config.clientId();
        const clientSecret = config.clientSecret();
        if (!clientId || !clientSecret) {
          throw new Error("Storage authorization must be renewed. Reconnect the account.");
        }
        const form = new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: tokens.refresh_token,
          grant_type: "refresh_token",
        });
        if (config.scope) form.set("scope", config.scope);
        const response = await fetchImpl(config.tokenUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form,
          signal: AbortSignal.timeout(12000),
        });
        const next = await response.json().catch(() => ({}));
        if (!response.ok || typeof next.access_token !== "string" || !next.access_token) {
          throw new Error("Storage authorization must be renewed. Reconnect the account.");
        }
        const expiresIn = Number(next.expires_in);
        const merged = {
          ...tokens,
          access_token: next.access_token,
          refresh_token: typeof next.refresh_token === "string" && next.refresh_token
            ? next.refresh_token
            : tokens.refresh_token,
          expires_at: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
        };
        const saved = await client.query(
          "UPDATE storage_connections SET encrypted_tokens=$1 WHERE organization_id=$2 AND provider=$3 AND status='connected' RETURNING provider",
          [cipher.encrypt(merged), organizationId, provider],
        );
        if (!saved.rowCount) throw new Error("The hotel's storage connection changed during token refresh. Reconnect the account.");
        await client.query("COMMIT");
        return merged.access_token;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    })();

    pending.set(key, refresh);
    try {
      return await refresh;
    } finally {
      if (pending.get(key) === refresh) pending.delete(key);
    }
  }

  return { accessToken };
}

module.exports = { createStorageTokenManager };

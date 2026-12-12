"use strict";

const { createTokenCipher } = require("./storage-security");

function createPaymentCredentialVault(keyText = process.env.PAYMENT_CREDENTIAL_ENCRYPTION_KEY) {
  const cipher = createTokenCipher(keyText);
  return Object.freeze({
    configured: cipher.configured,
    encrypt(value) {
      if (!cipher.configured) throw new Error("PAYMENT_CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          typeof value.webhookSecret !== "string" ||
          value.webhookSecret.length < 16 || value.webhookSecret.length > 4096) {
        throw new Error("A valid provider webhook secret is required.");
      }
      return cipher.encrypt({ webhookSecret: value.webhookSecret });
    },
    decrypt(value) {
      if (!cipher.configured) throw new Error("Payment credential encryption key is unavailable.");
      const result = cipher.decrypt(value);
      if (!result || typeof result !== "object" || Array.isArray(result) ||
          typeof result.webhookSecret !== "string" ||
          result.webhookSecret.length < 16 || result.webhookSecret.length > 4096) {
        throw new Error("Stored payment webhook credentials are invalid.");
      }
      return { webhookSecret: result.webhookSecret };
    },
  });
}

module.exports = { createPaymentCredentialVault };

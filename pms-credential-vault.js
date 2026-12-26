"use strict";

const { createTokenCipher } = require("./storage-security");

function validateCredentials(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error("PMS credentials must be a plain object.");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string")) {
    throw new Error("PMS credentials contain an unsupported field.");
  }
  const normalized = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) ||
        ["__proto__", "constructor", "prototype", "toJSON"].includes(key) ||
        !descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
      throw new Error("PMS credentials contain an unsupported field.");
    }
    const field = descriptor.value;
    if (!(typeof field === "string" || typeof field === "number" || typeof field === "boolean") ||
        (typeof field === "number" && !Number.isFinite(field))) {
      throw new Error("PMS credentials contain an unsupported field.");
    }
    Object.defineProperty(normalized, key, {
      value: field, enumerable: true, writable: true, configurable: true,
    });
  }

  // Enforce the aggregate bound before the per-field bound so oversized
  // payloads fail with the same deterministic limit error.
  const serialized = JSON.stringify(normalized);
  if (!serialized || Buffer.byteLength(serialized, "utf8") > 12 * 1024) {
    throw new Error("PMS credentials exceed the 12 KB limit.");
  }
  if (keys.some(key => typeof normalized[key] === "string" && normalized[key].length > 4096)) {
    throw new Error("PMS credentials contain an unsupported field.");
  }
  return normalized;
}

function createPmsCredentialVault(keyText = process.env.PMS_CREDENTIAL_ENCRYPTION_KEY) {
  const cipher = createTokenCipher(keyText);
  return Object.freeze({
    configured: cipher.configured,
    encrypt(value) {
      if (!cipher.configured) throw new Error("PMS_CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
      return cipher.encrypt(validateCredentials(value));
    },
    decrypt(value) {
      if (!cipher.configured) throw new Error("PMS credential encryption key is unavailable.");
      const result = cipher.decrypt(value);
      return validateCredentials(result);
    },
  });
}

module.exports = { validateCredentials, createPmsCredentialVault };

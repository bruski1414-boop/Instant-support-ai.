"use strict";

const crypto = require("node:crypto");

const ALLOWED_FIELDS = new Set([
  "clientId", "clientSecret", "propertyCode", "enabled", "token",
  "accessToken", "refreshToken", "apiKey", "apiSecret", "username",
  "password", "baseUrl", "accountId", "hotelId",
]);
const MAX_FIELD_BYTES = 4 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024;
const KEY_ENV = "PMS_CREDENTIAL_ENCRYPTION_KEY";

function validateCredentials(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) {
    throw new TypeError("credentials must be a plain object");
  }

  const keys = Reflect.ownKeys(input);
  const clean = Object.create(null);
  let totalBytes = 0;

  for (const key of keys) {
    if (typeof key !== "string" || !ALLOWED_FIELDS.has(key)) {
      throw new TypeError("unsupported field in PMS credentials");
    }
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
      throw new TypeError("unsupported field in PMS credentials");
    }
    const value = descriptor.value;
    if (typeof value !== "string" && typeof value !== "boolean") {
      throw new TypeError("unsupported field in PMS credentials");
    }
    const bytes = Buffer.byteLength(String(value), "utf8");
    if (bytes > MAX_FIELD_BYTES) throw new TypeError("unsupported field: value exceeds field limit");
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) throw new TypeError("PMS credentials exceed 12 KB limit");
    Object.defineProperty(clean, key, { value, enumerable: true, writable: true, configurable: true });
  }

  return clean;
}

function decodeKey(encoded) {
  if (typeof encoded !== "string" || !encoded.trim()) return null;
  let key;
  try { key = Buffer.from(encoded, "base64"); } catch { return null; }
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== encoded.trim().replace(/=+$/, "")) {
    throw new TypeError(KEY_ENV + " must be a base64-encoded 32-byte key");
  }
  return key;
}

function createPmsCredentialVault(encodedKey = process.env[KEY_ENV] || "") {
  const key = decodeKey(encodedKey);
  return Object.freeze({
    configured: Boolean(key),
    encrypt(credentials) {
      if (!key) throw new Error(KEY_ENV + " is required to encrypt PMS credentials");
      const clean = validateCredentials(credentials);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(clean), "utf8"),
        cipher.final(),
      ]);
      const authTag = cipher.getAuthTag();
      return ["v1", iv.toString("base64"), authTag.toString("base64"), ciphertext.toString("base64")].join(".");
    },
    decrypt(payload) {
      if (!key) throw new Error(KEY_ENV + " is required to decrypt PMS credentials");
      if (typeof payload !== "string") throw new TypeError("invalid encrypted PMS credential payload");
      const parts = payload.split(".");
      if (parts.length !== 4 || parts[0] !== "v1") throw new TypeError("unsupported encrypted PMS credential payload");
      try {
        const iv = Buffer.from(parts[1], "base64");
        const tag = Buffer.from(parts[2], "base64");
        const ciphertext = Buffer.from(parts[3], "base64");
        if (iv.length !== 12 || tag.length !== 16 || ciphertext.length > MAX_TOTAL_BYTES + 1024) {
          throw new Error("invalid encrypted payload");
        }
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
        return validateCredentials(JSON.parse(plaintext));
      } catch {
        throw new Error("Unable to decrypt PMS credentials");
      }
    },
  });
}

module.exports = { createPmsCredentialVault, validateCredentials };

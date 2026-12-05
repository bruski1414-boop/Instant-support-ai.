"use strict";
const crypto = require("node:crypto");

function createGuestBookingAccessToken() {
  return crypto.randomBytes(32).toString("base64url");
}
function hashGuestBookingAccessToken(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}
function matchesGuestBookingAccessToken(token, expectedHash) {
  const actual = hashGuestBookingAccessToken(token);
  if (!actual || typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedHash)) return false;
  return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expectedHash, "hex"));
}
module.exports = { createGuestBookingAccessToken, hashGuestBookingAccessToken, matchesGuestBookingAccessToken };

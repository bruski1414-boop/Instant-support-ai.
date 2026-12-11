"use strict";

const { amountToMinorUnits, minorUnitsToAmount } = require("./hotel-deposit-policy");

const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const IDEMPOTENCY_KEY = /^[a-z0-9][a-z0-9._-]{15,127}$/;
const E164 = /^\+[1-9][0-9]{7,14}$/;
const CURRENCY = /^[A-Z]{3}$/;
const UUID_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value) {
  if (typeof value !== "string" || !UUID_DATE.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validateBookingIntake(body = {}, idempotencyKey, now = new Date()) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Provide a valid booking request object." };
  }

  const key = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
  const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
  const guestFullName = typeof body.guestFullName === "string" ? body.guestFullName.trim() : "";
  const guestPhone = typeof body.guestPhone === "string" ? body.guestPhone.trim() : "";
  const arrivalDate = typeof body.arrivalDate === "string" ? body.arrivalDate : "";
  const departureDate = typeof body.departureDate === "string" ? body.departureDate : "";
  const roomType = typeof body.roomType === "string" ? body.roomType.trim() : "";
  const occupancy = body.occupancy;
  const currency = typeof body.currency === "string" ? body.currency.trim().toUpperCase() : "";

  if (!IDEMPOTENCY_KEY.test(key) ||
      !PROVIDER.test(provider) ||
      guestFullName.length < 2 || guestFullName.length > 160 ||
      /[\u0000-\u001f\u007f]/.test(guestFullName) ||
      !E164.test(guestPhone) ||
      !isRealDate(arrivalDate) ||
      !isRealDate(departureDate) ||
      !Number.isInteger(occupancy) || occupancy < 1 || occupancy > 20 ||
      roomType.length < 1 || roomType.length > 120 ||
      /[\u0000-\u001f\u007f]/.test(roomType) ||
      !CURRENCY.test(currency) ||
      body.availabilityConfirmed !== true) {
    return {
      ok: false,
      error: "Provide valid guest and stay details, an idempotency key, and explicit staff confirmation that availability was checked.",
    };
  }

  const current = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(current)) {
    return { ok: false, error: "The booking validation date is invalid." };
  }
  const today = new Date(current).toISOString().slice(0, 10);
  if (arrivalDate < today || departureDate <= arrivalDate) {
    return {
      ok: false,
      error: "Arrival and departure dates must be valid, non-past dates with departure after arrival.",
    };
  }

  let totalMinor;
  try {
    totalMinor = amountToMinorUnits(body.totalAmount, "Total amount");
    if (totalMinor <= 0) throw new Error("Total amount must be greater than zero.");
  } catch (error) {
    return { ok: false, error: error.message };
  }

  return {
    ok: true,
    value: {
      idempotencyKey: key,
      provider,
      guestFullName,
      guestPhone,
      arrivalDate,
      departureDate,
      roomType,
      occupancy,
      currency,
      totalAmount: minorUnitsToAmount(totalMinor),
      totalMinor,
    },
  };
}

module.exports = { validateBookingIntake, isRealDate };

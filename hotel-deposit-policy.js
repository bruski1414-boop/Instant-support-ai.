const CURRENCY_CODE = /^[A-Z]{3}$/;
const DECIMAL_AMOUNT = /^(?:0|[1-9][0-9]{0,9})(?:\.([0-9]{1,2}))?$/;

function amountToMinorUnits(value, fieldName) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0 || value >= 10000000000) {
      throw new Error(fieldName + " must be a non-negative amount with at most two decimal places.");
    }
    const scaled = value * 100;
    const rounded = Math.round(scaled);
    if (Math.abs(scaled - rounded) > 1e-7 || !Number.isSafeInteger(rounded)) {
      throw new Error(fieldName + " must be a non-negative amount with at most two decimal places.");
    }
    return rounded;
  }

  const raw = String(value ?? "");
  if (!DECIMAL_AMOUNT.test(raw)) throw new Error(fieldName + " must be a non-negative amount with at most two decimal places.");
  const [whole, fraction = ""] = raw.split(".");
  const minor = Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
  if (!Number.isSafeInteger(minor)) throw new Error(fieldName + " is outside the supported amount range.");
  return minor;
}

function minorUnitsToAmount(minor) {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error("Amount must be a non-negative safe integer.");
  return (minor / 100).toFixed(2);
}

function calculateDeposit({ policy, totalAmount, currency }) {
  if (!policy || policy.enabled !== true) throw new Error("The hotel's deposit policy is not enabled.");
  if (!CURRENCY_CODE.test(String(policy.currency || "")) || currency !== policy.currency) {
    throw new Error("The booking quote currency does not match the hotel's deposit policy.");
  }
  const totalMinor = amountToMinorUnits(totalAmount, "Total amount");
  if (totalMinor <= 0) throw new Error("Total amount must be greater than zero.");

  const minimumMinor = amountToMinorUnits(policy.min_deposit_amount ?? "0.01", "Minimum deposit");
  const maximumMinor = policy.max_deposit_amount == null ? null : amountToMinorUnits(policy.max_deposit_amount, "Maximum deposit");
  if (maximumMinor !== null && maximumMinor < minimumMinor) throw new Error("Maximum deposit cannot be less than minimum deposit.");
  if (minimumMinor > totalMinor) throw new Error("The minimum deposit exceeds the booking total.");

  let calculatedMinor;
  if (policy.deposit_type === "percentage") {
    const percentage = Number(policy.percentage);
    if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) throw new Error("The configured deposit percentage is invalid.");
    const basisPoints = Math.round(percentage * 100);
    // Integer arithmetic: nearest minor unit, with half values rounded up.
    calculatedMinor = Number((BigInt(totalMinor) * BigInt(basisPoints) + 5000n) / 10000n);
  } else if (policy.deposit_type === "fixed") {
    calculatedMinor = amountToMinorUnits(policy.fixed_amount, "Fixed deposit");
  } else {
    throw new Error("The hotel's deposit policy type is unsupported.");
  }

  calculatedMinor = Math.max(calculatedMinor, minimumMinor);
  if (maximumMinor !== null) calculatedMinor = Math.min(calculatedMinor, maximumMinor);
  calculatedMinor = Math.min(calculatedMinor, totalMinor);
  if (calculatedMinor <= 0) throw new Error("Calculated deposit must be greater than zero.");

  return {
    currency,
    totalAmount: minorUnitsToAmount(totalMinor),
    depositAmount: minorUnitsToAmount(calculatedMinor),
    remainingAmount: minorUnitsToAmount(totalMinor - calculatedMinor),
    policyVersion: Number.isInteger(policy.version) ? policy.version : null,
  };
}


function validateDepositPolicyInput(body = {}) {
  const depositType = body.depositType;
  const currency = typeof body.currency === "string" ? body.currency : "";
  const enabled = body.enabled;
  const percentage = body.percentage ?? null;
  const fixedAmount = body.fixedAmount ?? null;
  const minimum = body.minDepositAmount ?? "0.01";
  const maximum = body.maxDepositAmount ?? null;
  const validAmount = (value) => typeof value === "string" && DECIMAL_AMOUNT.test(value);
  const validPercent = (value) =>
    (typeof value === "number" || (typeof value === "string" && /^(?:[0-9]{1,3})(?:\.[0-9]{1,2})?$/.test(value))) &&
    Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 100;
  const valid = ["percentage", "fixed"].includes(depositType) &&
    CURRENCY_CODE.test(currency) && typeof enabled === "boolean" &&
    validAmount(minimum) && Number(minimum) > 0 &&
    (maximum === null || (validAmount(maximum) && Number(maximum) > 0)) &&
    (maximum === null || Number(maximum) >= Number(minimum)) &&
    (depositType === "percentage"
      ? validPercent(percentage) && fixedAmount === null
      : validAmount(fixedAmount) && Number(fixedAmount) > 0 && percentage === null);
  if (!valid) return null;
  return { depositType, currency, enabled, percentage, fixedAmount, minimum, maximum };
}

module.exports = { amountToMinorUnits, minorUnitsToAmount, calculateDeposit, validateDepositPolicyInput };

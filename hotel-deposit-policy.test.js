const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateDeposit, amountToMinorUnits, minorUnitsToAmount, validateDepositPolicyInput } = require("./hotel-deposit-policy");

const base = {
  enabled: true,
  deposit_type: "percentage",
  percentage: "50.00",
  fixed_amount: null,
  currency: "THB",
  min_deposit_amount: "100.00",
  max_deposit_amount: null,
  version: 3,
};

test("calculates hotel-configured percentage deposit and remaining balance", () => {
  assert.deepEqual(calculateDeposit({ policy: base, totalAmount: "10000.00", currency: "THB" }), {
    currency: "THB", totalAmount: "10000.00", depositAmount: "5000.00", remainingAmount: "5000.00", policyVersion: 3,
  });
});

test("supports a hotel-configured fixed deposit", () => {
  const policy = { ...base, deposit_type: "fixed", percentage: null, fixed_amount: "750.00" };
  assert.equal(calculateDeposit({ policy, totalAmount: "2000.00", currency: "THB" }).depositAmount, "750.00");
});

test("caps a fixed deposit at the booking total", () => {
  const policy = { ...base, deposit_type: "fixed", percentage: null, fixed_amount: "1500.00" };
  assert.equal(calculateDeposit({ policy, totalAmount: "1000.00", currency: "THB" }).depositAmount, "1000.00");
});

test("applies minimum and maximum deposit limits", () => {
  const policy = { ...base, percentage: "10.00", min_deposit_amount: "500.00", max_deposit_amount: "700.00" };
  assert.equal(calculateDeposit({ policy, totalAmount: "10000.00", currency: "THB" }).depositAmount, "700.00");
});

test("rejects disabled policy and currency mismatch", () => {
  assert.throws(() => calculateDeposit({ policy: { ...base, enabled: false }, totalAmount: "1000.00", currency: "THB" }), /not enabled/);
  assert.throws(() => calculateDeposit({ policy: base, totalAmount: "1000.00", currency: "USD" }), /currency does not match/);
});

test("rejects invalid percentage, invalid totals, and minimum above total", () => {
  assert.throws(() => calculateDeposit({ policy: { ...base, percentage: "0" }, totalAmount: "1000.00", currency: "THB" }), /percentage is invalid/);
  assert.throws(() => calculateDeposit({ policy: base, totalAmount: "0.00", currency: "THB" }), /greater than zero/);
  assert.throws(() => calculateDeposit({ policy: { ...base, min_deposit_amount: "2000.00" }, totalAmount: "1000.00", currency: "THB" }), /minimum deposit exceeds/);
});

test("uses integer minor units and rounds percentage half up", () => {
  const policy = { ...base, percentage: "12.50", min_deposit_amount: "0.01" };
  assert.equal(calculateDeposit({ policy, totalAmount: "10.02", currency: "THB" }).depositAmount, "1.25");
  assert.equal(amountToMinorUnits("12.34", "amount"), 1234);
  assert.equal(minorUnitsToAmount(1234), "12.34");
  assert.throws(() => amountToMinorUnits("1.234", "amount"), /at most two decimal places/);
});

test("calculates large deposits without floating-point multiplication drift", () => {
  const policy = { ...base, percentage: "99.99", min_deposit_amount: "0.01" };
  assert.equal(
    calculateDeposit({ policy, totalAmount: "9999999999.99", currency: "THB" }).depositAmount,
    "9998999999.99",
  );
});

test("validates percentage and fixed hotel policy API payloads", () => {
  assert.deepEqual(validateDepositPolicyInput({
    depositType: "percentage", percentage: "35.5", currency: "THB", enabled: true,
    minDepositAmount: "100.00", maxDepositAmount: "5000.00",
  }), {
    depositType: "percentage", percentage: "35.5", fixedAmount: null, currency: "THB",
    enabled: true, minimum: "100.00", maximum: "5000.00",
  });
  assert.deepEqual(validateDepositPolicyInput({
    depositType: "fixed", fixedAmount: "750.00", currency: "EUR", enabled: false,
  }), {
    depositType: "fixed", percentage: null, fixedAmount: "750.00", currency: "EUR",
    enabled: false, minimum: "0.01", maximum: null,
  });
});

test("rejects malformed, contradictory, or unsafe hotel policy API payloads", () => {
  const valid = { depositType: "percentage", percentage: "35.5", currency: "THB", enabled: true };
  for (const invalid of [
    { ...valid, percentage: "0" },
    { ...valid, percentage: "100.01" },
    { ...valid, percentage: "1.234" },
    { ...valid, percentage: "1e2" },
    { ...valid, currency: "thb" },
    { ...valid, minDepositAmount: "0" },
    { ...valid, minDepositAmount: "10.00", maxDepositAmount: "9.99" },
    { ...valid, fixedAmount: "50.00" },
    { ...valid, enabled: "true" },
    { ...valid, maxDepositAmount: "99999999999.00" },
    { depositType: "fixed", fixedAmount: "0.00", currency: "THB", enabled: true },
  ]) assert.equal(validateDepositPolicyInput(invalid), null);
});

test("rejects numeric deposit amounts that would require silent rounding", () => {
  assert.equal(amountToMinorUnits(12.34, "amount"), 1234);
  assert.throws(() => amountToMinorUnits(12.345, "amount"), /at most two decimal places/);
  assert.throws(() => amountToMinorUnits(12.341, "amount"), /at most two decimal places/);
  assert.throws(() => amountToMinorUnits(10000000000, "amount"), /at most two decimal places/);
  assert.throws(() => calculateDeposit({ policy: base, totalAmount: 100.001, currency: "THB" }), /at most two decimal places/);
});

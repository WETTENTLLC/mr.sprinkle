const test = require("node:test");
const assert = require("node:assert/strict");
const { paymentAmounts } = require("../lib/payment-amounts");

test("full payment charges the complete server-calculated total", () => {
  assert.deepEqual(paymentAmounts(2500, "full"), { totalCents: 250000, dueCents: 250000 });
});

test("deposit is half the total in cents", () => {
  assert.deepEqual(paymentAmounts(2500, "deposit"), { totalCents: 250000, dueCents: 125000 });
});

test("deposit rounds a half-cent upward", () => {
  assert.deepEqual(paymentAmounts(10.01, "deposit"), { totalCents: 1001, dueCents: 501 });
});

test("invalid totals and payment choices are rejected", () => {
  assert.equal(paymentAmounts(0, "full"), null);
  assert.equal(paymentAmounts(-10, "deposit"), null);
  assert.equal(paymentAmounts(100, "installments"), null);
  assert.equal(paymentAmounts(Number.NaN, "full"), null);
});

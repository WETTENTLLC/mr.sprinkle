"use strict";

function paymentAmounts(total, paymentType) {
  if (!Number.isFinite(total) || total <= 0) return null;
  if (paymentType !== "full" && paymentType !== "deposit") return null;
  const totalCents = Math.round(total * 100);
  if (!Number.isSafeInteger(totalCents) || totalCents < 100) return null;
  // Round a half-cent upward so the deposit never under-collects half.
  const dueCents = paymentType === "full" ? totalCents : Math.ceil(totalCents / 2);
  return { totalCents, dueCents };
}

module.exports = { paymentAmounts };

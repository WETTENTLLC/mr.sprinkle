const Stripe = require("stripe");
const crypto = require("node:crypto");
const stripeMode = require("../../lib/stripe-mode");
async function db(path, method, body) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY, base = process.env.SUPABASE_URL;
  if (!key || !base) throw new Error("Quote service unavailable");
  const r = await fetch(base.replace(/\/$/, "") + "/rest/v1/" + path, {
    method, headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json", Prefer: "return=representation" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const t = await r.text(); if (!r.ok) throw new Error("Quote storage error " + r.status + ": " + t);
  return t ? JSON.parse(t) : [];
}
module.exports = async function(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: "Method not allowed" }); }
  try {
    if (!stripeMode.isLiveSecretKey(process.env.STRIPE_SECRET_KEY)) return res.status(503).json({ error: "Checkout is temporarily unavailable." });
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const paymentType = ["deposit", "full", "balance"].includes(req.body?.paymentType) ? req.body.paymentType : "";
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token) || !paymentType) return res.status(400).json({ error: "Valid quote link and payment choice are required." });
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const rows = await db("grillz_quotes?customer_token_hash=eq." + hash + "&select=id,quote_reference,customer_email,approved_total_cents,deposit_cents,balance_cents,status,expires_at");
    const q = rows[0];
    if (!q) return res.status(404).json({ error: "Quote not found." });
    if (!["quote_sent", "deposit_paid"].includes(q.status) || !q.approved_total_cents || !q.expires_at || new Date(q.expires_at) <= new Date() || (paymentType === "deposit" && q.status !== "quote_sent") || (paymentType === "balance" && q.status !== "deposit_paid")) {
      return res.status(409).json({ error: "This quote is not currently payable. Please contact Mr. Sprinkle." });
    }
    const due = paymentType === "deposit" ? Number(q.deposit_cents) : paymentType === "balance" ? Number(q.balance_cents) : Number(q.approved_total_cents);
    if (!Number.isSafeInteger(due) || due < 100) return res.status(400).json({ error: "The selected payment amount is unavailable." });
    const reference = q.quote_reference;
    const session = await new Stripe(process.env.STRIPE_SECRET_KEY).checkout.sessions.create({
      mode: "payment", payment_method_configuration: "pmc_1UfIsKKAZi7NGhxc6ScnQ0rn",
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: due, product_data: {
        name: paymentType === "deposit" ? "Mr. Sprinkle custom grillz quote — deposit" : paymentType === "balance" ? "Mr. Sprinkle custom grillz quote — remaining balance" : "Mr. Sprinkle custom grillz quote — full payment",
        description: "Quote " + reference + (paymentType === "deposit" ? ". Initial deposit." : paymentType === "balance" ? ". Remaining balance." : "")
      } } }],
      customer_email: q.customer_email, client_reference_id: reference,
      metadata: { product_type: "grillz_quote", quote_id: q.id, quote_reference: reference, payment_type: paymentType, amount_due_cents: String(due), total_amount_cents: String(q.approved_total_cents) },
      payment_intent_data: { metadata: { product_type: "grillz_quote", quote_reference: reference, payment_type: paymentType } },
      success_url: "https://mrsprinklereno.com/payment-success.html?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://mrsprinklereno.com/quote.html?token=" + encodeURIComponent(token)
    }, { idempotencyKey: "quote:" + q.id + ":" + paymentType + ":" + Date.now() });
    const updated = await db("grillz_quotes?id=eq." + encodeURIComponent(q.id), "PATCH", {
      stripe_checkout_session_id: session.id, status: paymentType === "balance" ? "deposit_paid" : "awaiting_payment", updated_at: new Date().toISOString()
    });
    if (!updated[0]) {
      try { await new Stripe(process.env.STRIPE_SECRET_KEY).checkout.sessions.expire(session.id); } catch (_) {}
      throw new Error("Could not link payment session to quote");
    }
    return res.status(200).json({ checkoutUrl: session.url, amountDue: due / 100, paymentType });
  } catch (e) { console.error("Quote checkout failed:", e.message); return res.status(500).json({ error: "We could not start quote payment. Please contact Mr. Sprinkle." }); }
};

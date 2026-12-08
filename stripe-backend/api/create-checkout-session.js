const Stripe = require("stripe");
const crypto = require("node:crypto");
const estimateEngine = require("../lib/grill-estimate");
const stripeMode = require("../lib/stripe-mode");
const { paymentAmounts } = require("../lib/payment-amounts");

const stripe = () => {
  if (!stripeMode.isLiveSecretKey(process.env.STRIPE_SECRET_KEY)) {
    throw new Error("Live Stripe secret key is not configured");
  }
  return new Stripe(process.env.STRIPE_SECRET_KEY);
};

const allowedOrigins = () => new Set(
  (process.env.ALLOWED_ORIGINS || "https://mrsprinklereno.com,https://www.mrsprinklereno.com")
    .split(",").map((v) => v.trim()).filter(Boolean)
);

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && allowedOrigins().has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  return !origin || allowedOrigins().has(origin);
}

async function db(path, method = "GET", body) {
  const base = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !serviceKey) throw new Error("Order storage is not configured");
  const response = await fetch(base.replace(/\/$/, "") + "/rest/v1/" + path, {
    method,
    headers: {
      apikey: serviceKey,
      Authorization: "Bearer " + serviceKey,
      "Content-Type": "application/json",
      Prefer: "return=representation"
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const text = await response.text();
  if (!response.ok) throw new Error("Order storage returned " + response.status + ": " + text);
  return text ? JSON.parse(text) : [];
}

module.exports = async function handler(req, res) {
  if (!setCors(req, res)) return res.status(403).json({ error: "Origin not allowed" });
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({ error: "Method not allowed" });
  }

  let orderReference = null;
  let createdSession = null;
  let sessionExpired = false;
  try {
    if (!stripeMode.isLiveSecretKey(process.env.STRIPE_SECRET_KEY)) {
      return res.status(503).json({ error: "Live checkout is not configured." });
    }

    const body = req.body || {};
    const config = body.configuration && typeof body.configuration === "object"
      ? body.configuration
      : null;
    if (!config) return res.status(400).json({ error: "A Grill Maker configuration is required." });

    const estimate = estimateEngine.calculate(config);
    if (!estimate.ok) return res.status(400).json({ error: estimate.error || "The configuration is invalid." });
    if (estimate.status !== "estimate" || !Number.isFinite(estimate.total)) {
      return res.status(422).json({
        error: "This design needs a custom quote before payment.",
        quoteRequired: true,
        quoteReasons: estimate.quoteReasons,
        knownSubtotal: estimate.knownSubtotal,
        pricingVersion: estimate.version
      });
    }

    const customerEmail = typeof body.customerEmail === "string" ? body.customerEmail.trim() : "";
    if (!customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return res.status(400).json({ error: "Please provide a valid email address." });
    }

    const paymentType = body.paymentType === "deposit" ? "deposit" : body.paymentType === "full" ? "full" : null;
    if (!paymentType) return res.status(400).json({ error: "Choose full payment or a 50% deposit." });

    const customerName = typeof body.customerName === "string" ? body.customerName.trim().slice(0, 160) : "";
    const customerPhone = typeof body.customerPhone === "string" ? body.customerPhone.trim().slice(0, 40) : "";
    const appointment = body.appointment && typeof body.appointment === "object" ? body.appointment : {};
    const appointmentMode = typeof appointment.mode === "string" ? appointment.mode.slice(0, 40) : "";
    const appointmentDate = typeof appointment.date === "string" ? appointment.date.slice(0, 10) : "";
    const appointmentTime = typeof appointment.time === "string" ? appointment.time.slice(0, 5) : "";
    if (paymentType === "deposit" && (!customerName || !customerPhone || !/^\\d{4}-\\d{2}-\\d{2}$/.test(appointmentDate) || !/^\\d{2}:\\d{2}$/.test(appointmentTime))) {
      return res.status(400).json({ error: "Please provide your name, phone number, and preferred appointment date and time before paying the deposit." });
    }

    const amounts = paymentAmounts(estimate.total, paymentType);
    if (!amounts || amounts.totalCents < 100 || amounts.dueCents < 100) {
      return res.status(400).json({ error: "The calculated order total is invalid." });
    }

    orderReference = crypto.randomUUID();
    const description = estimateEngine.summaryText(estimate).slice(0, 4500);

    // Persist the server-calculated order before creating a payable session.
    // If storage is unavailable, no Stripe checkout is created.
    const inserted = await db("orders", "POST", {
      order_reference: orderReference,
      status: "pending",
      customer_email: customerEmail,
      amount_cents: amounts.dueCents,
      currency: "usd",
      pricing_version: estimate.version,
      configuration: estimate.config,
      estimate_snapshot: {
        lines: estimate.lines,
        total_cents: amounts.totalCents,
        amount_due_cents: amounts.dueCents,
        balance_due_cents: amounts.totalCents - amounts.dueCents,
        payment_type: paymentType,
        priority: paymentType === "deposit" ? "high" : "normal",
        customer_details: { name: customerName, phone: customerPhone, email: customerEmail },
        appointment: { mode: appointmentMode, date: appointmentDate, time: appointmentTime },
        summary: description
      }
    });
    if (!inserted[0]) throw new Error("Order record could not be confirmed");

    const session = await stripe().checkout.sessions.create({
      mode: "payment",
      payment_method_configuration: "pmc_1UfIsKKAZi7NGhxc6ScnQ0rn",
      line_items: [{
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: amounts.dueCents,
          product_data: {
            name: paymentType === "deposit" ? "Mr. Sprinkle grillz order — 50% deposit" : "Mr. Sprinkle custom grillz order",
            description: paymentType === "deposit"
              ? description + "\n50% deposit. Remaining balance is due before fulfillment."
              : description
          }
        }
      }],
      customer_email: customerEmail,
      client_reference_id: orderReference,
      metadata: {
        product_type: "grillz_order",
        order_reference: orderReference,
        source: "mrsprinklereno.com",
        pricing_version: estimate.version,
        payment_type: paymentType,
        priority: paymentType === "deposit" ? "high" : "normal",
        total_amount_cents: String(amounts.totalCents),
        amount_due_cents: String(amounts.dueCents)
      },
      payment_intent_data: {
        metadata: {
          product_type: "grillz_order",
          order_reference: orderReference,
          pricing_version: estimate.version,
          payment_type: paymentType
        }
      },
      success_url: "https://mrsprinklereno.com/payment-success.html?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://mrsprinklereno.com/payment-cancelled.html"
    }, { idempotencyKey: orderReference });

    createdSession = session;
    await db("orders?order_reference=eq." + encodeURIComponent(orderReference), "PATCH", {
      stripe_checkout_session_id: session.id,
      updated_at: new Date().toISOString()
    });

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      checkoutUrl: session.url,
      orderReference,
      total: amounts.totalCents / 100,
      amountDue: amounts.dueCents / 100,
      balanceDue: (amounts.totalCents - amounts.dueCents) / 100,
      paymentType,
      currency: "usd",
      pricingVersion: estimate.version,
      summary: description
    });
  } catch (error) {
    if (createdSession && createdSession.status === "open") {
      try {
        await stripe().checkout.sessions.expire(createdSession.id);
        sessionExpired = true;
      } catch (expireError) {
        console.error("Could not expire unlinked grillz checkout session:", expireError.message);
      }
    }
    if (orderReference) {
      try {
        await db("orders?order_reference=eq." + encodeURIComponent(orderReference), "PATCH", {
          status: createdSession ? (sessionExpired ? "expired" : "pending") : "payment_failed",
          updated_at: new Date().toISOString()
        });
      } catch (updateError) {
        console.error("Could not mark failed grillz order:", updateError.message);
      }
    }
    console.error("Stripe Checkout session creation failed:", error.message);
    return res.status(500).json({ error: "We could not start checkout. Please contact Mr. Sprinkle." });
  }
};

const Stripe = require("stripe");
const nodemailer = require("nodemailer");
const crypto = require("node:crypto");
const stripeMode = require("../lib/stripe-mode");
module.exports.config = { api: { bodyParser: false } };

function raw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function env() {
  for (const k of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "GIFT_CARD_ENCRYPTION_KEY", "GMAIL_USER", "GMAIL_APP_PASSWORD", "GIFT_CARD_FROM_EMAIL"]) {
    if (!process.env[k]) throw new Error("Missing " + k);
  }
  if (!stripeMode.isLiveSecretKey(process.env.STRIPE_SECRET_KEY)) throw new Error("Live Stripe key required");
}
async function db(path, method = "GET", body) {
  const response = await fetch(process.env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/" + path, {
    method,
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY,
      "Content-Type": "application/json",
      Prefer: "return=representation,resolution=ignore-duplicates"
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const text = await response.text();
  if (!response.ok) throw new Error("Supabase " + response.status + ": " + text);
  return text ? JSON.parse(text) : [];
}
function key() {
  const value = Buffer.from(process.env.GIFT_CARD_ENCRYPTION_KEY, "base64");
  if (value.length !== 32) throw new Error("GIFT_CARD_ENCRYPTION_KEY must be base64-encoded 32 bytes");
  return value;
}
function encrypt(code) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
}
function decrypt(blob) {
  const [iv, tag, data] = blob.split(".");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}
async function sendGiftCard(email, code, value) {
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com", port: 465, secure: true,
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD }
  });
  await transporter.sendMail({
    from: process.env.GIFT_CARD_FROM_EMAIL,
    to: email,
    subject: "Your Mr. Sprinkle Gift Card",
    html: "<div style='background:#080808;color:#fff;padding:28px;font-family:Arial'><h1 style='color:#d4af37'>Mr. Sprinkle Luxury Gift Card</h1><p>Your gift card is ready.</p><h2 style='color:#d4af37'>$" + (value / 100).toFixed(2) + " value</h2><p>Gift card code:</p><h2 style='letter-spacing:2px'>" + code + "</h2><p>Keep this code private. Contact wettentertainmentllc@gmail.com for assistance.</p></div>"
  });
}
async function fulfillGiftCard(session) {
  if (session.payment_status !== "paid" || session.metadata?.product_type !== "gift_card") return false;
  const face = Number(session.metadata.face_value_cents);
  const email = session.customer_details?.email || session.customer_email;
  if (!Number.isSafeInteger(face) || face < 10000 || face > 150000 || face % 5000 !== 0) throw new Error("Invalid gift card face value");
  if (!email) throw new Error("Paid gift card checkout has no customer email");
  const recipientEmail = typeof session.metadata.recipient_email === "string" && session.metadata.recipient_email.trim()
    ? session.metadata.recipient_email.trim()
    : email;
  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(recipientEmail)) throw new Error("Paid gift card checkout has an invalid recipient email");
  let cards = await db("gift_cards?stripe_checkout_session_id=eq." + encodeURIComponent(session.id));
  let code;
  if (cards.length) {
    code = decrypt(cards[0].code_ciphertext);
  } else {
    code = "MS-" + crypto.randomBytes(5).toString("hex").toUpperCase() + "-" + crypto.randomBytes(3).toString("hex").toUpperCase();
    const hash = crypto.createHash("sha256").update(code).digest("hex");
    cards = await db("gift_cards?on_conflict=stripe_checkout_session_id", "POST", {
      code_hash: hash, code_last4: code.slice(-4), code_ciphertext: encrypt(code),
      face_value_cents: face, balance_cents: face, currency: "usd", status: "active",
      purchaser_email: email, stripe_checkout_session_id: session.id,
      stripe_payment_intent_id: typeof session.payment_intent === "string" ? session.payment_intent : null
    });
  }
  if (!cards[0]) cards = await db("gift_cards?stripe_checkout_session_id=eq." + encodeURIComponent(session.id));
  if (!cards[0]) throw new Error("Gift card record could not be confirmed");
  await db("gift_card_transactions?on_conflict=idempotency_key", "POST", {
    gift_card_id: cards[0].id, transaction_type: "issuance", amount_cents: face,
    idempotency_key: "issue:" + session.id, reference: session.id
  });
  await sendGiftCard(recipientEmail, code, face);
  return true;
}
async function notifyPriorityGrillzOrder(order, session) {
  const snapshot = order.estimate_snapshot || {};
  const customer = snapshot.customer_details || {};
  const appointment = snapshot.appointment || {};
  const total = Number(snapshot.total_cents || snapshot.total_amount_cents || session.metadata.total_amount_cents);
  const paid = Number(session.amount_total || 0);
  const remaining = Math.max(0, total - paid);
  const summary = snapshot.summary || "Design summary is available in the saved order record.";
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com", port: 465, secure: true,
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD }
  });
  await transporter.sendMail({
    from: process.env.GIFT_CARD_FROM_EMAIL,
    to: "wettentertainmentllc@gmail.com",
    subject: "HIGH PRIORITY — 50% GRILLZ DEPOSIT PAID — " + order.order_reference,
    text: [
      "A customer has paid the 50% deposit. Move this order to the high-priority queue.",
      "Order reference: " + order.order_reference,
      "Customer: " + (customer.name || "Not provided"),
      "Email: " + (customer.email || order.customer_email || ""),
      "Phone: " + (customer.phone || "Not provided"),
      "Appointment mode: " + (appointment.mode || "Not provided"),
      "Preferred appointment: " + [appointment.date, appointment.time].filter(Boolean).join(" "),
      "Deposit paid: $" + (paid / 100).toFixed(2),
      "Estimated total: $" + (total / 100).toFixed(2),
      "Remaining balance: $" + (remaining / 100).toFixed(2),
      "",
      "Design details:",
      summary
    ].join("\n")
  });
}
async function processGrillz(session, eventType) {
  if (session.metadata?.product_type !== "grillz_order") return false;
  const reference = session.metadata.order_reference;
  if (!reference) throw new Error("Grillz checkout is missing its order reference");
  const rows = await db("orders?order_reference=eq." + encodeURIComponent(reference));
  const order = rows[0];
  if (!order) throw new Error("Grillz order record was not found");
  if (order.stripe_checkout_session_id && order.stripe_checkout_session_id !== session.id) throw new Error("Grillz checkout session does not match its order");
  const now = new Date().toISOString();
  if (eventType === "checkout.session.expired") {
    if (!["paid", "deposit_paid"].includes(order.status)) await db("orders?order_reference=eq." + encodeURIComponent(reference), "PATCH", { status: "expired", updated_at: now });
  } else if (eventType === "checkout.session.async_payment_failed") {
    if (!["paid", "deposit_paid"].includes(order.status)) await db("orders?order_reference=eq." + encodeURIComponent(reference), "PATCH", { status: "payment_failed", updated_at: now });
  } else if (session.payment_status === "paid") {
    const due = Number(session.metadata.amount_due_cents);
    const total = Number(session.metadata.total_amount_cents);
    const paymentType = session.metadata.payment_type;
    const expectedDue = paymentType === "deposit" ? Math.ceil(total / 2) : paymentType === "full" ? total : NaN;
    if (!Number.isSafeInteger(due) || !Number.isSafeInteger(total) || due < 100 || total < due || due !== expectedDue || session.amount_total !== due || Number(order.amount_cents) !== due) {
      throw new Error("Grillz payment amount does not match the saved order");
    }
    const nextStatus = paymentType === "deposit" ? "deposit_paid" : "paid";
    const updatedRows = await db("orders?order_reference=eq." + encodeURIComponent(reference), "PATCH", {
      status: nextStatus,
      payment_intent_id: typeof session.payment_intent === "string" ? session.payment_intent : null,
      paid_at: now, updated_at: now
    });
    if (paymentType === "deposit" && order.status !== "deposit_paid") {
      await notifyPriorityGrillzOrder({ ...order, ...(updatedRows[0] || {}), status: nextStatus }, session);
    }
  }
  return true;
}
async function processGrillzQuote(session, eventType) {
  if (session.metadata?.product_type !== "grillz_quote") return false;
  const reference = session.metadata.quote_reference;
  if (!reference) throw new Error("Grillz quote payment is missing its reference");
  const rows = await db("grillz_quotes?quote_reference=eq." + encodeURIComponent(reference));
  const quote = rows[0];
  if (!quote) throw new Error("Grillz quote record was not found");
  if (quote.stripe_checkout_session_id && quote.stripe_checkout_session_id !== session.id) throw new Error("Quote checkout session does not match its quote");
  const now = new Date().toISOString();
  if (eventType === "checkout.session.expired" || eventType === "checkout.session.async_payment_failed") {
    if (!["fully_paid", "deposit_paid"].includes(quote.status)) {
      await db("grillz_quotes?quote_reference=eq." + encodeURIComponent(reference), "PATCH", { status: "quote_sent", stripe_checkout_session_id: null, updated_at: now });
    }
    return true;
  }
  if (session.payment_status === "paid") {
    const due = Number(session.metadata.amount_due_cents);
    const total = Number(session.metadata.total_amount_cents);
    const paymentType = session.metadata.payment_type;
    const expected = paymentType === "deposit" ? Number(quote.deposit_cents) : paymentType === "balance" ? Number(quote.balance_cents) : Number(quote.approved_total_cents);
    if (!Number.isSafeInteger(due) || !Number.isSafeInteger(total) || due < 100 || total !== Number(quote.approved_total_cents) || due !== expected || session.amount_total !== due) throw new Error("Quote payment amount does not match the approved quote");
    const status = paymentType === "deposit" ? "deposit_paid" : "fully_paid";
    await db("grillz_quotes?quote_reference=eq." + encodeURIComponent(reference), "PATCH", { status, stripe_payment_intent_id: typeof session.payment_intent === "string" ? session.payment_intent : null, paid_at: now, updated_at: now });
  }
  return true;
}
module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).send("Method not allowed");
  }
  let eventPath;
  try {
    env();
    const event = new Stripe(process.env.STRIPE_SECRET_KEY).webhooks.constructEvent(
      await raw(req), req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET
    );
    if (!stripeMode.isLiveEvent(event)) return res.status(400).send("Live events only");
    eventPath = "stripe_webhook_events?stripe_event_id=eq." + encodeURIComponent(event.id);
    const prior = await db(eventPath);
    if (prior[0]?.processing_status === "processed" || prior[0]?.processing_status === "ignored") {
      return res.status(200).json({ received: true, duplicate: true });
    }
    if (!prior.length) {
      await db("stripe_webhook_events?on_conflict=stripe_event_id", "POST", {
        stripe_event_id: event.id, event_type: event.type, livemode: event.livemode,
        processing_status: "received", payload: event
      });
    }
    await db(eventPath, "PATCH", {
      processing_status: "received", attempt_count: (prior[0]?.attempt_count || 0) + 1, last_error: null
    });

    const supported = [
      "checkout.session.completed", "checkout.session.async_payment_succeeded",
      "checkout.session.async_payment_failed", "checkout.session.expired"
    ];
    if (!supported.includes(event.type)) {
      await db(eventPath, "PATCH", { processing_status: "ignored", processed_at: new Date().toISOString() });
      return res.status(200).json({ received: true, ignored: true });
    }
    const session = event.data.object;
    if (await processGrillz(session, event.type)) {
      await db(eventPath, "PATCH", { processing_status: "processed", processed_at: new Date().toISOString(), last_error: null });
      return res.status(200).json({ received: true, grillzOrder: true });
    }
    if (await processGrillzQuote(session, event.type)) {
      await db(eventPath, "PATCH", { processing_status: "processed", processed_at: new Date().toISOString(), last_error: null });
      return res.status(200).json({ received: true, grillzQuote: true });
    }
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      const fulfilled = await fulfillGiftCard(session);
      if (!fulfilled) {
        await db(eventPath, "PATCH", { processing_status: "ignored", processed_at: new Date().toISOString() });
        return res.status(200).json({ received: true, ignored: true });
      }
    } else {
      // Gift-card sessions that fail or expire are not fulfilled.
      await db(eventPath, "PATCH", { processing_status: "ignored", processed_at: new Date().toISOString() });
      return res.status(200).json({ received: true, ignored: true });
    }
    await db(eventPath, "PATCH", { processing_status: "processed", processed_at: new Date().toISOString(), last_error: null });
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("Stripe webhook fulfillment error", error.message);
    if (eventPath) {
      try { await db(eventPath, "PATCH", { processing_status: "failed", last_error: error.message }); } catch (_) {}
    }
    return res.status(500).send("Webhook processing failed; Stripe may retry.");
  }
};

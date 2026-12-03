const crypto = require("node:crypto");
const nodemailer = require("nodemailer");
const estimateEngine = require("../../lib/grill-estimate");

const allowed = new Set((process.env.ALLOWED_ORIGINS || "https://mrsprinklereno.com,https://www.mrsprinklereno.com").split(",").map(v => v.trim()));
function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && !allowed.has(origin)) return false;
  if (origin) { res.setHeader("Access-Control-Allow-Origin", origin); res.setHeader("Vary", "Origin"); res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS"); res.setHeader("Access-Control-Allow-Headers", "Content-Type"); }
  return true;
}
async function db(path, method, body) {
  const base = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error("Quote storage is not configured");
  const r = await fetch(base.replace(/\/$/, "") + "/rest/v1/" + path, {
    method, headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json", Prefer: "return=representation" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const text = await r.text(); if (!r.ok) throw new Error("Quote storage error " + r.status + ": " + text);
  return text ? JSON.parse(text) : [];
}
function emailer() {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD || !process.env.GIFT_CARD_FROM_EMAIL) throw new Error("Email service is not configured");
  return nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } });
}
module.exports = async function handler(req, res) {
  if (!cors(req, res)) return res.status(403).json({ error: "Origin not allowed" });
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") { res.setHeader("Allow", "POST, OPTIONS"); return res.status(405).json({ error: "Method not allowed" }); }
  try {
    const b = req.body || {};
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 120) : "";
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    const phone = typeof b.phone === "string" ? b.phone.trim().slice(0, 40) : "";
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !b.configuration || typeof b.configuration !== "object") {
      return res.status(400).json({ error: "Name, valid email, and a Grill Maker design are required." });
    }
    const estimate = estimateEngine.calculate(b.configuration);
    if (!estimate.ok || estimate.status !== "quote") {
      return res.status(422).json({ error: "This design does not require a custom quote. Use standard checkout instead." });
    }
    estimate.config.customArtworkNotes = typeof b.configuration.customArtworkNotes === "string" ? b.configuration.customArtworkNotes.trim().slice(0, 4000) : "";
    estimate.config.customArtworkFileName = typeof b.configuration.customArtworkFileName === "string" ? b.configuration.customArtworkFileName.trim().slice(0, 180) : "";
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const reference = "MSQ-" + crypto.randomBytes(5).toString("hex").toUpperCase();
    const rows = await db("grillz_quotes", "POST", {
      quote_reference: reference, customer_name: name, customer_email: email, customer_phone: phone || null,
      configuration: estimate.config, quote_reasons: estimate.quoteReasons, pricing_version: estimate.version,
      known_subtotal_cents: Math.round(estimate.knownSubtotal * 100), status: "pending_review", customer_token_hash: tokenHash
    });
    if (!rows[0]) throw new Error("Quote request could not be saved");
    const link = "https://mrsprinklereno.com/quote.html?token=" + encodeURIComponent(token);
    await emailer().sendMail({
      from: process.env.GIFT_CARD_FROM_EMAIL, to: email,
      subject: "Mr. Sprinkle received your custom grillz quote request",
      html: "<div style='background:#080808;color:#fff;padding:28px;font-family:Arial'><h1 style='color:#d4af37'>Mr. Sprinkle</h1><p>Hi " + name.replace(/[&<>"]/g, "") + ",</p><p>We received your custom design and it is awaiting review. No payment has been taken and no final price has been set yet.</p><p>Reference: <strong>" + reference + "</strong></p><p><a style='color:#d4af37' href='" + link + "'>View your quote status</a></p></div>"
    });
    await emailer().sendMail({
      from: process.env.GIFT_CARD_FROM_EMAIL, to: "wettentertainmentllc@gmail.com",
      subject: "New Grillz Quote Request — " + reference,
      text: "A new custom grillz quote request is awaiting review.\nReference: " + reference + "\nCustomer: " + name + "\nEmail: " + email + "\nPhone: " + (phone || "Not provided") + "\nReasons: " + estimate.quoteReasons.join("; ") + "\nKnown subtotal: $" + estimate.knownSubtotal.toFixed(2) + "\nReview it in the private Grillz Quote Admin page."
    });
    return res.status(201).json({ ok: true, quoteReference: reference, status: "pending_review", message: "Your design was submitted for review. No payment has been taken." });
  } catch (e) {
    console.error("Grillz quote request failed:", e.message);
    return res.status(500).json({ error: "We could not submit your quote request. Please contact Mr. Sprinkle." });
  }
};

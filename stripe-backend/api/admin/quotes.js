const crypto = require("node:crypto");
const nodemailer = require("nodemailer");

const allowedOrigins = new Set((process.env.ALLOWED_ORIGINS || "https://mrsprinklereno.com,https://www.mrsprinklereno.com").split(",").map(v => v.trim()));
function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && !allowedOrigins.has(origin)) return false;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, PATCH, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
  return true;
}
function authorized(req) {
  const expected = process.env.GRILLZ_QUOTES_ADMIN_KEY || "";
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function db(path, method = "GET", body) {
  const base = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error("Quote storage is not configured");
  const r = await fetch(base.replace(/\/$/, "") + "/rest/v1/" + path, {
    method, headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json", Prefer: "return=representation" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const t = await r.text(); if (!r.ok) throw new Error("Quote storage error " + r.status + ": " + t);
  return t ? JSON.parse(t) : [];
}
function mailer() {
  return nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } });
}
module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!cors(req, res)) return res.status(403).json({ error: "Origin not allowed" });
  if (req.method === "OPTIONS") return res.status(204).end();
  if (!authorized(req)) return res.status(401).json({ error: "Unauthorized" });
  try {
    if (req.method === "GET") {
      const rows = await db("grillz_quotes?select=id,quote_reference,customer_name,customer_email,customer_phone,configuration,quote_reasons,line_items,known_subtotal_cents,approved_total_cents,deposit_cents,balance_cents,currency,status,expires_at,created_at,notes&order=created_at.desc&limit=100");
      return res.status(200).json({ quotes: rows });
    }
    if (req.method !== "PATCH") { res.setHeader("Allow", "GET, PATCH"); return res.status(405).json({ error: "Method not allowed" }); }
    const b = req.body || {};
    const reference = typeof b.quoteReference === "string" ? b.quoteReference : "";
    const lines = Array.isArray(b.lineItems) ? b.lineItems : null;
    const total = Number(b.totalCents), deposit = Number(b.depositCents);
    const expires = typeof b.expiresAt === "string" ? new Date(b.expiresAt) : null;
    if (!reference || !lines || !lines.length || !lines.every(x => x && typeof x.label === "string" && x.label.trim() && Number.isSafeInteger(Number(x.amountCents)) && Number(x.amountCents) >= 0) ||
        !Number.isSafeInteger(total) || total < 100 || !Number.isSafeInteger(deposit) || deposit < 0 || deposit > total ||
        !expires || !Number.isFinite(expires.getTime()) || expires <= new Date()) {
      return res.status(400).json({ error: "Provide itemized lines, a valid total, deposit, and future expiry." });
    }
    const sum = lines.reduce((n, x) => n + Number(x.amountCents), 0);
    if (sum !== total) return res.status(400).json({ error: "Itemized line items must add up exactly to the approved total." });
    const existing = await db("grillz_quotes?quote_reference=eq." + encodeURIComponent(reference) + "&select=id,status");
    if (!existing[0]) return res.status(404).json({ error: "Quote not found." });
    if (!["pending_review", "new"].includes(existing[0].status)) return res.status(409).json({ error: "Only pending quote requests can be approved." });
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const rows = await db("grillz_quotes?quote_reference=eq." + encodeURIComponent(reference), "PATCH", {
      customer_token_hash: tokenHash,
      line_items: lines.map(x => ({ label: x.label.trim().slice(0, 160), amount_cents: Number(x.amountCents) })),
      approved_total_cents: total, deposit_cents: deposit, balance_cents: total - deposit,
      expires_at: expires.toISOString(), status: "quote_sent", approved_at: new Date().toISOString(),
      notes: typeof b.notes === "string" ? b.notes.slice(0, 2000) : null, updated_at: new Date().toISOString()
    });
    if (!rows[0]) return res.status(404).json({ error: "Quote not found." });
    const link = "https://mrsprinklereno.com/quote.html?token=" + encodeURIComponent(token);
    await mailer().sendMail({
      from: process.env.GIFT_CARD_FROM_EMAIL, to: rows[0].customer_email,
      subject: "Your Mr. Sprinkle custom grillz quote is ready",
      html: "<div style='background:#080808;color:#fff;padding:28px;font-family:Arial'><h1 style='color:#d4af37'>Your custom quote is ready</h1><p>Quote reference: " + reference + "</p><p>Approved total: $" + (total / 100).toFixed(2) + "</p><p>Deposit due: $" + (deposit / 100).toFixed(2) + "</p><p>Remaining balance: $" + ((total - deposit) / 100).toFixed(2) + "</p><p>Expires: " + expires.toISOString().slice(0, 10) + "</p><p><a style='color:#d4af37' href='" + link + "'>Review your itemized quote</a></p></div>"
    });
    return res.status(200).json({ ok: true, quote: rows[0] });
  } catch (e) {
    console.error("Grillz quote admin error:", e.message);
    return res.status(500).json({ error: "Quote administration failed." });
  }
};

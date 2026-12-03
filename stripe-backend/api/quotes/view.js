const crypto = require("node:crypto");
async function db(path) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY, base = process.env.SUPABASE_URL;
  if (!key || !base) throw new Error("Quote service unavailable");
  const r = await fetch(base.replace(/\/$/, "") + "/rest/v1/" + path, { headers: { apikey: key, Authorization: "Bearer " + key } });
  const t = await r.text(); if (!r.ok) throw new Error("Quote lookup failed: " + r.status);
  return t ? JSON.parse(t) : [];
}
module.exports = async function(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") { res.setHeader("Allow", "GET"); return res.status(405).json({ error: "Method not allowed" }); }
  try {
    const token = typeof req.query?.token === "string" ? req.query.token : "";
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).json({ error: "A valid quote link is required." });
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const rows = await db("grillz_quotes?customer_token_hash=eq." + hash + "&select=quote_reference,customer_name,configuration,quote_reasons,line_items,known_subtotal_cents,approved_total_cents,deposit_cents,balance_cents,currency,status,expires_at,created_at");
    const q = rows[0]; if (!q) return res.status(404).json({ error: "This quote link is invalid or has expired." });
    if (q.expires_at && new Date(q.expires_at) < new Date() && ["quote_sent","awaiting_payment"].includes(q.status)) {
      return res.status(200).json({ quote: { ...q, status: "expired" } });
    }
    return res.status(200).json({ quote: q });
  } catch (e) { console.error("Quote view failed:", e.message); return res.status(500).json({ error: "Unable to load this quote." }); }
};

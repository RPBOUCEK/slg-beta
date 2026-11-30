/*
 * SLG website inquiry connector (Cloudflare Worker)
 *
 * The Contact form on shipslg.com POSTs JSON here. This Worker:
 *   1. checks the submission (honeypot, needs an email or phone, size limits)
 *   2. adds a row to the "Website Inquiries" SharePoint list (Microsoft Graph, app-only)
 *   3. posts a short notice to Slack: name, organization, request, lane and a link to the row
 *      (no email, phone or message text in Slack; those stay in SharePoint)
 *
 * It stores nothing itself. Secrets are Cloudflare Worker secrets, never in this repo:
 *   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET   Entra app "SLG Website Inquiries" (Sites.Selected, write on Operations only)
 *   SP_SITE_ID, SP_LIST_ID                         the Operations site and the Website Inquiries list
 *   SLACK_WEBHOOK_URL                              incoming webhook for the inquiries channel
 */

const ALLOWED_ORIGINS = ["https://shipslg.com", "https://www.shipslg.com"];

// website field name -> SharePoint column internal name
const FIELDS = {
  "Name": "Title",
  "Organization": "Organization",
  "Email": "Email",
  "Phone": "Phone",
  "Organization type": "OrganizationType",
  "Preferred contact": "PreferredContact",
  "Request": "Request",
  "Lane": "Lane",
  "Destination country": "DestinationCountry",
  "Destination city": "DestinationCity",
  "Origin": "ShippingFrom",
  "Cargo type": "CargoType",
  "Shipment size": "ShipmentSize",
  "Timing": "Timing",
  "Message": "Message",
};
const MAX_FIELD = 300, MAX_MESSAGE = 5000;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    const reply = (status, body) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return reply(405, { ok: false, error: "POST only" });
    if (!ALLOWED_ORIGINS.includes(origin)) return reply(403, { ok: false, error: "Not allowed" });

    let data;
    try { data = await request.json(); } catch { return reply(400, { ok: false, error: "Bad request" }); }
    if (!data || typeof data !== "object") return reply(400, { ok: false, error: "Bad request" });

    // bots fill the hidden field; pretend it worked so they move on
    if (data._honey) return reply(200, { ok: true });

    const fields = {};
    for (const [webName, col] of Object.entries(FIELDS)) {
      let v = data[webName];
      if (v == null) continue;
      v = String(v).trim();
      if (!v) continue;
      fields[col] = v.slice(0, col === "Message" ? MAX_MESSAGE : MAX_FIELD);
    }
    if (!fields.Email && !fields.Phone) return reply(400, { ok: false, error: "Leave an email or phone number so we can reply." });
    if (fields.Email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.Email)) return reply(400, { ok: false, error: "That email address doesn't look right." });
    if (!fields.Title) fields.Title = fields.Email || fields.Phone;
    fields.Status = "New";
    fields.SourcePage = String(data._page || "").slice(0, MAX_FIELD);

    // 1. SharePoint
    let itemUrl = "";
    try {
      const token = await graphToken(env);
      const r = await fetch(`https://graph.microsoft.com/v1.0/sites/${env.SP_SITE_ID}/lists/${env.SP_LIST_ID}/items`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ fields }),
      });
      if (!r.ok) throw new Error(`Graph ${r.status}: ${(await r.text()).slice(0, 300)}`);
      const item = await r.json();
      itemUrl = item.webUrl ? item.webUrl.replace(/\/[^/]+$/, `/DispForm.aspx?ID=${item.id}`) : "";
    } catch (err) {
      console.error("sharepoint", err.message);
      await slack(env, `:warning: A website inquiry could not be saved to SharePoint (${err.message.slice(0, 120)}). Ask the sender to resend, or check the connector.`);
      return reply(502, { ok: false, error: "send failed" });
    }

    // 2. Slack (best effort; the row is already saved)
    const who = [fields.Title, fields.Organization && `(${fields.Organization})`].filter(Boolean).join(" ");
    const what = [fields.Request, [fields.Lane, fields.DestinationCountry].filter(Boolean).join(" / ")].filter(Boolean).join(" · ");
    await slack(env, `:inbox_tray: *New website inquiry* from ${who}${what ? `\n${what}` : ""}${itemUrl ? `\n<${itemUrl}|Open in SharePoint>` : ""}`);

    return reply(200, { ok: true });
  },
};

async function graphToken(env) {
  const r = await fetch(`https://login.microsoftonline.com/${env.MS_TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.MS_CLIENT_ID,
      client_secret: env.MS_CLIENT_SECRET,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`token: ${j.error || r.status}`);
  return j.access_token;
}

async function slack(env, text) {
  if (!env.SLACK_WEBHOOK_URL) return;
  try {
    await fetch(env.SLACK_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  } catch (err) { console.error("slack", err.message); }
}

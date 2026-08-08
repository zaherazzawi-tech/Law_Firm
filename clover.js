// clover.js — creates Clover POS orders from Vapi order_summary output.
//
// Design notes:
//  - Menu matching is EXACT (case-insensitive, whitespace-collapsed). No fuzzy
//    matching: the agent has the menu verbatim in its prompt, so a miss means
//    something genuinely went wrong and staff should see it, not a guess.
//  - Quantity is expanded into repeated line items — Clover's atomic_order
//    endpoint has no quantity field.
//  - Modifiers ride along as line-item notes, not Clover modifier objects
//    (those need per-item modifier group IDs the merchant may not have set up).
//  - Never throws. Returns a result object so email/Slack always still send.
//
// Env: CLOVER_ENV=production switches the base URL. Merchant credentials are
// no longer per-client env vars — they come from the clover_tokens table,
// written by /api/clover-callback when the merchant authorizes the app.

import { createClient } from "@supabase/supabase-js";

const CLOVER_BASE =
  process.env.CLOVER_ENV === "production"
    ? "https://api.clover.com"
    : "https://apisandbox.dev.clover.com";

const CLOVER_ENV_NAME =
  process.env.CLOVER_ENV === "production" ? "production" : "sandbox";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

let sb = null;
if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
  sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// Keyed by the same client_id the webhook already resolves.
// Menu keys must match the assistant prompt's menu exactly (lowercased here).
// Credentials live in clover_tokens — only the menu map belongs here.
export const CLOVER_CLIENTS = {
  wowkabab: {
    menu: {
      "gyro plate": "NHE8K6W4FCRYW",
      "chicken plate": "ZMZ3S0M80JDYP",
      "beef plate": "KABKCM3N8M2VG",
    },
  },
};

// Same shape as supabase-clients.js: short TTL, and a stale entry is better
// than no order when the DB blips.
const TTL_MS = 60 * 1000;
const tokenCache = new Map(); // client_id -> { row, at }

function fromCache(clientId, allowStale) {
  const hit = tokenCache.get(clientId);
  if (!hit) return null;
  if (!allowStale && Date.now() - hit.at > TTL_MS) return null;
  return hit.row;
}

/**
 * Merchant credentials for a client, from clover_tokens. Never throws.
 * @returns {Promise<{merchant_id:string, access_token:string, environment:string}|null>}
 */
async function getCloverCredentials(clientId) {
  const fresh = fromCache(clientId, false);
  if (fresh !== null) return fresh;

  if (sb) {
    try {
      // client_id isn't unique in clover_tokens (merchant_id is), so a client
      // with two connected merchants would match twice — take the newest.
      const { data, error } = await sb
        .from("clover_tokens")
        .select("merchant_id,access_token,environment")
        .eq("client_id", clientId)
        .order("connected_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!error) {
        // Cache misses too, so an unconnected client doesn't hit the DB every call.
        tokenCache.set(clientId, { row: data || null, at: Date.now() });
        return data || null;
      }
      console.error("[clover] token lookup failed:", error.message);
    } catch (err) {
      console.error("[clover] token lookup threw:", err.message);
    }
  }

  const stale = fromCache(clientId, true);
  if (stale) {
    console.warn(`[clover] using stale token cache for '${clientId}'`);
    return stale;
  }

  return null;
}

/** Called after a merchant reconnects, so a new token takes effect immediately. */
export function invalidateToken(clientId) {
  if (clientId) tokenCache.delete(String(clientId).trim());
  else tokenCache.clear();
}

const normalize = (s) =>
  String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

/** Map extracted order_items onto Clover line items. */
export function buildLineItems(orderItems, menu) {
  const lineItems = [];
  const unmatched = [];

  for (const entry of orderItems || []) {
    const itemId = menu[normalize(entry.item_name)];
    const qty = Math.max(1, Math.round(Number(entry.quantity) || 1));

    if (!itemId) {
      unmatched.push(`${qty}x ${entry.item_name || "(unnamed item)"}`);
      continue;
    }

    const note = (entry.modifiers || []).join(", ").slice(0, 255);
    for (let i = 0; i < qty; i++) {
      lineItems.push(note ? { item: { id: itemId }, note } : { item: { id: itemId } });
    }
  }

  return { lineItems, unmatched };
}

/**
 * Create a Clover order. Always resolves — check `.ok`.
 * Refuses (skipped:true) rather than guessing when the call left any doubt.
 */
export async function createCloverOrder(clientId, data) {
  const cfg = CLOVER_CLIENTS[clientId];
  if (!cfg) return { ok: false, skipped: true, reason: `No Clover menu map for client "${clientId}"` };

  if (data.order_confirmed === false) {
    return { ok: false, skipped: true, reason: "Caller never confirmed the read-back" };
  }
  if ((data.unmatched_requests || []).length > 0) {
    return {
      ok: false,
      skipped: true,
      reason: "Call contained requests the agent could not match",
      unmatched: data.unmatched_requests,
    };
  }

  const { lineItems, unmatched } = buildLineItems(data.order_items, cfg.menu);

  if (unmatched.length) {
    return { ok: false, skipped: true, reason: "Item(s) not found in the menu map", unmatched };
  }
  if (!lineItems.length) {
    return { ok: false, skipped: true, reason: "No orderable items in this call" };
  }

  // Looked up last: the checks above are free, and there's no point querying
  // for credentials on an order we were never going to send.
  if (!sb) {
    return {
      ok: false,
      skipped: true,
      reason: "Clover credential lookup unavailable — SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set",
    };
  }

  const creds = await getCloverCredentials(clientId);
  if (!creds || !creds.access_token || !creds.merchant_id) {
    return {
      ok: false,
      skipped: true,
      reason: `No Clover connection on file for "${clientId}" — the merchant needs to authorize the app`,
    };
  }

  // A sandbox token against the production API (or vice versa) fails in a way
  // that reads like a permissions bug. Say what it actually is.
  if (creds.environment && creds.environment !== CLOVER_ENV_NAME) {
    return {
      ok: false,
      skipped: true,
      reason: `Clover token for "${clientId}" is ${creds.environment}, but this webhook is running against ${CLOVER_ENV_NAME}`,
    };
  }

  const noteParts = [
    data.caller_name ? `Phone order — ${data.caller_name}` : "Phone order",
    data.callback_number || null,
    data.pickup_time_minutes ? `pickup ~${data.pickup_time_minutes} min` : null,
    data.order_type === "delivery" ? "DELIVERY" : null,
    data.special_instructions || null,
  ].filter(Boolean);

  const body = {
    orderCart: {
      lineItems,
      note: noteParts.join(" · ").slice(0, 255),
    },
  };

  try {
    const resp = await fetch(
      `${CLOVER_BASE}/v3/merchants/${creds.merchant_id}/atomic_order/orders`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );

    const text = await resp.text();

    if (!resp.ok) {
      console.error("[clover] create failed", resp.status, text.slice(0, 300));
      return { ok: false, status: resp.status, reason: `clover ${resp.status} ${text}`.slice(0, 400) };
    }

    const order = JSON.parse(text);
    console.log(`[clover] created ${order.id} — ${lineItems.length} line item(s), total ${order.total}`);
    return { ok: true, orderId: order.id, total: order.total, lineItemCount: lineItems.length };
  } catch (err) {
    console.error("[clover] request error", err);
    return { ok: false, reason: err.message };
  }
}

/** Email banner: green when it reached the POS, orange when staff must act. */
export function cloverStatusHtml(result) {
  if (!result) return "";

  if (result.ok) {
    return `<div style="background:#e8f5e9;border-left:4px solid #2e7d32;padding:10px 14px;border-radius:6px;margin-bottom:16px;">
      <strong style="color:#2e7d32;">✓ Sent to POS</strong> — order <code>${result.orderId}</code>,
      ${result.lineItemCount} item(s), $${(result.total / 100).toFixed(2)}
    </div>`;
  }

  const extra = result.unmatched?.length
    ? `<br><strong>Needs attention:</strong> ${result.unmatched.join(", ")}`
    : "";

  return `<div style="background:#fff3e0;border-left:4px solid #e65100;padding:10px 14px;border-radius:6px;margin-bottom:16px;">
    <strong style="color:#e65100;">⚠ NOT sent to POS — enter this order manually</strong><br>
    ${result.reason || "Unknown error"}${extra}
  </div>`;
}

/** Slack one-liner for the same result. */
export function cloverStatusSlack(result) {
  if (!result) return null;
  if (result.ok) return `*POS:* :white_check_mark: sent — order ${result.orderId} ($${(result.total / 100).toFixed(2)})`;
  return `*POS:* :warning: NOT sent — ${result.reason}`;
}

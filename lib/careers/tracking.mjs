// Delivery tracking for careers emails. Brevo already records what happened to each
// message (delivered, opened, bounced...); we read that report hourly and when /admin is
// opened, instead of receiving webhooks. That also covers emails sent before this existed.
//
// Stored under one key, `mailtrack`: { <messageId>: { deliveredAt, openedAt, lastOpenAt, opens, ... } }
// Application records are never touched here, so a sync cannot overwrite an admin's edit.

const KEY = "mailtrack";
const FAIL = {
  hardBounces: "bounced", bounces: "bounced", softBounces: "bounced",
  blocked: "blocked", invalid: "invalid address", error: "error",
};

/** Brevo wraps ids in <...> in some places and not in others. */
export const mailId = (id) => String(id || "").replace(/^<|>$/g, "");

const first = (a, b) => (!a ? b : !b ? a : Date.parse(a) <= Date.parse(b) ? a : b);
const last = (a, b) => (!a ? b : !b ? a : Date.parse(a) >= Date.parse(b) ? a : b);

/** Fold Brevo's event list into one record per message. */
export function foldEvents(events) {
  const out = {};
  for (const e of events || []) {
    const id = mailId(e.messageId);
    if (!id || !e.event) continue;
    const t = (out[id] ||= {});
    if (e.event === "delivered") t.deliveredAt = first(t.deliveredAt, e.date);
    else if (e.event === "opened") {
      t.openedAt = first(t.openedAt, e.date);
      t.lastOpenAt = last(t.lastOpenAt, e.date);
      t.opens = (t.opens || 0) + 1;
    } else if (e.event === "clicks") t.clickedAt = first(t.clickedAt, e.date);
    // loaded by a mail app's privacy proxy: a machine fetched it, not proof a person looked
    else if (e.event === "loadedByProxy") t.proxyAt = first(t.proxyAt, e.date);
    else if (e.event === "deferred") t.deferredAt = last(t.deferredAt, e.date);
    else if (e.event === "spam") t.spamAt = first(t.spamAt, e.date);
    else if (FAIL[e.event] && last(t.failedAt, e.date) === e.date) {
      t.failedAt = e.date;
      t.failure = FAIL[e.event];
      t.reason = String(e.reason || "").slice(0, 300);
    }
  }
  return out;
}

/** Older events drop out of Brevo's window, so new data adds to what we have. */
function merge(a = {}, b) {
  const m = { ...a, ...b };
  for (const k of ["deliveredAt", "openedAt", "clickedAt", "proxyAt", "spamAt"]) {
    const v = first(a[k], b[k]);
    if (v) m[k] = v;
  }
  for (const k of ["lastOpenAt", "deferredAt"]) {
    const v = last(a[k], b[k]);
    if (v) m[k] = v;
  }
  if (a.opens || b.opens) m.opens = Math.max(a.opens || 0, b.opens || 0);
  if (a.failedAt && last(a.failedAt, b.failedAt) === a.failedAt) {
    m.failedAt = a.failedAt; m.failure = a.failure; m.reason = a.reason;
  }
  return m;
}

/** sent | delayed | delivered | opened | failed | spam */
export function mailState(t) {
  if (!t) return "sent";
  if (t.spamAt) return "spam";
  if (t.openedAt || t.clickedAt) return "opened";
  if (t.failedAt && (!t.deliveredAt || Date.parse(t.failedAt) > Date.parse(t.deliveredAt))) return "failed";
  if (t.deliveredAt || t.proxyAt) return "delivered";
  return t.deferredAt ? "delayed" : "sent";
}

export async function getTracking(store) {
  const all = (await store.get(KEY, { type: "json" })) || {};
  for (const id of Object.keys(all)) all[id].state = mailState(all[id]);
  return all;
}

export const trackFor = (all, messageId) => all[mailId(messageId)] || null;

/** Read Brevo's report and save anything new. Never throws: returns { tracking, error? }. */
export async function syncTracking(store, env) {
  const saved = (await store.get(KEY, { type: "json" })) || {};
  let error;
  if (!env?.CAREERS_BREVO_KEY) error = "email is not set up";
  else {
    try {
      const r = await fetch("https://api.brevo.com/v3/smtp/statistics/events?days=90&limit=2500&sort=desc", {
        headers: { "api-key": env.CAREERS_BREVO_KEY, accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) error = `Brevo ${r.status}: ${j.message || "could not read the delivery report"}`;
      else {
        const before = JSON.stringify(saved);
        for (const [id, t] of Object.entries(foldEvents(j.events))) saved[id] = merge(saved[id], t);
        if (JSON.stringify(saved) !== before) await store.setJSON(KEY, saved);
      }
    } catch (e) {
      error = e?.name === "TimeoutError" ? "Brevo timed out" : String(e?.message || e);
    }
  }
  if (error) console.error("[careers] mail tracking:", error);
  for (const id of Object.keys(saved)) saved[id].state = mailState(saved[id]);
  return { tracking: saved, ...(error ? { error } : {}) };
}

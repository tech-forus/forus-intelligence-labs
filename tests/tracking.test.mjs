import { test } from "node:test";
import assert from "node:assert/strict";
import { handle, hourly, processQueue, queueFollowUps } from "../lib/careers/handlers.mjs";
import { hashPassword } from "../lib/careers/auth.mjs";
import { foldEvents, mailState, syncTracking, getTracking } from "../lib/careers/tracking.mjs";
import { deadlinePassed } from "../lib/careers/assignment.mjs";

const DAY = 86400000;
function memStore() {
  const m = new Map();
  return {
    async set(k, v, o = {}) { m.set(k, { data: v, metadata: o.metadata || {} }); },
    async setJSON(k, v) { m.set(k, { data: JSON.stringify(v), metadata: {} }); },
    async get(k, o = {}) { const e = m.get(k); if (!e) return null; return o.type === "json" ? JSON.parse(e.data) : e.data; },
    async getWithMetadata(k) { const e = m.get(k); return e ? { data: e.data, metadata: e.metadata } : null; },
    async delete(k) { m.delete(k); },
    async list({ prefix = "" } = {}) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; },
  };
}
const ENV = { CAREERS_BREVO_KEY: "k", CAREERS_FROM_EMAIL: "careers@x.com", CAREERS_REPLY_TO: "team@x.com" };

/** Fake Brevo: `events` (or an error Response) for the report; returns the emails sent. */
async function brevo(events, fn) {
  const sent = [], real = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    if (String(u).includes("/statistics/events")) return events instanceof Response ? events.clone() : Response.json(events ? { events } : {});
    sent.push(JSON.parse(init.body));
    return Response.json({ messageId: `<new${sent.length}@brevo>` }, { status: 201 });
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return sent;
}
const ev = (event, date, extra) => ({ messageId: "<m1@brevo>", email: "a@x.com", event, date, ...extra });
const noonIST = () => Date.parse(new Date().toISOString().slice(0, 10) + "T06:30:00Z");

async function setup(over = {}, cfg = { followUp: true, followUpDaysBefore: 3 }) {
  const store = memStore();
  const at = noonIST();
  await store.setJSON("app/app-000001", {
    id: "app-000001", fullName: "Asha Rao", email: "a@x.com", role: "hardware", roleTitle: "Hardware Innovator",
    status: "assignment-sent", pending: null,
    assignment: {
      status: "sent", sentAt: new Date(at - 10 * DAY).toISOString(), deadline: new Date(at + 2 * DAY).toISOString(),
      deadlineLabel: "20 December 2026", messageId: "<m1@brevo>",
    },
    ...over,
  });
  await store.setJSON("assignment/hardware", cfg);
  await store.set("assignment-file/hardware", new TextEncoder().encode("%PDF-x"), { metadata: { fileName: "Task.pdf" } });
  const app = () => store.get("app/app-000001", { type: "json" });
  const ctx = { store, ip: "1.1.1.1", env: ENV };
  process.env.ADMIN_PASSWORD_HASH = hashPassword("pw-for-tests-only");
  const { token } = await (await handle(new Request("https://x/api/careers/admin/login", {
    method: "POST", body: JSON.stringify({ username: "tech", password: "pw-for-tests-only" }),
  }), ctx)).json();
  delete process.env.ADMIN_PASSWORD_HASH;
  const A = (p, method = "GET", body) => handle(new Request("https://x/api/careers/admin" + p, {
    method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}` },
  }), ctx);
  return { store, at, app, A };
}

test("event folding and states", () => {
  const s = (...e) => mailState(foldEvents(e)["m1@brevo"]);
  assert.equal(mailState(undefined), "sent");
  assert.equal(s(ev("requests", "2026-12-01T00:00:00Z")), "sent");
  assert.equal(s(ev("deferred", "2026-12-01T00:00:00Z")), "delayed");
  assert.equal(s(ev("softBounces", "2026-12-01T00:00:00Z"), ev("delivered", "2026-12-01T01:00:00Z")), "delivered", "a retry got through");
  assert.equal(s(ev("hardBounces", "2026-12-01T00:00:00Z", { reason: "no such user" })), "failed");
  assert.equal(s(ev("blocked", "2026-12-01T00:00:00Z")), "failed");
  assert.equal(s(ev("loadedByProxy", "2026-12-01T00:00:00Z")), "delivered", "a proxy load is not an open");
  const t = foldEvents([ev("opened", "2026-12-03T00:00:00Z"), ev("opened", "2026-12-02T00:00:00Z"), ev("delivered", "2026-12-01T00:00:00Z")])["m1@brevo"];
  assert.deepEqual([t.openedAt, t.lastOpenAt, t.opens, mailState(t)], ["2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z", 2, "opened"]);
});

test("sync keeps older facts, survives Brevo errors and empty reports", async () => {
  const { store, A } = await setup();
  await brevo([ev("delivered", "2026-12-01T00:00:00Z")], () => syncTracking(store, ENV));
  await brevo([ev("opened", "2026-12-05T00:00:00Z")], () => syncTracking(store, ENV));
  await brevo(null, () => syncTracking(store, ENV));
  const t = (await getTracking(store))["m1@brevo"];
  assert.equal(t.deliveredAt, "2026-12-01T00:00:00Z");
  assert.equal(t.state, "opened");
  let j;
  await brevo(Response.json({ message: "Key not found" }, { status: 401 }), async () => { j = await (await A("/sync-mail", "POST")).json(); });
  assert.match(j.error, /401.*Key not found/);
  assert.equal(j.tracking["m1@brevo"].state, "opened");
  assert.equal((await (await A("/applications")).json()).tracking["m1@brevo"].state, "opened");
});

test("automatic reminder goes once, with the PDF", async () => {
  const { store, at, app } = await setup();
  assert.equal(await queueFollowUps(store, at), 1);
  const sent = await brevo([], () => processQueue(store, ENV));
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /due 20 December 2026/);
  assert.equal(sent[0].attachment[0].name, "Task.pdf");
  const a = await app();
  assert.equal(a.followup.status, "sent");
  assert.equal(a.pending, null);
  assert.equal(await queueFollowUps(store, at + DAY), 0, "never a second automatic one");
});

test("no automatic reminder when it should not go", async () => {
  const cases = {
    "switched off": [{}, { followUp: false }],
    "submitted": [{ status: "assignment-submitted" }],
    "moved on": [{ status: "interview" }],
    "cancelled before": [{ followup: { status: "cancelled" } }],
    "another email queued": [{ pending: { kind: "regret" } }],
  };
  for (const [name, args] of Object.entries(cases)) {
    const { store, at } = await setup(...args);
    assert.equal(await queueFollowUps(store, at), 0, name);
  }
  const { store, at } = await setup();
  assert.equal(await queueFollowUps(store, at - 4 * DAY), 0, "too early");
  assert.equal(await queueFollowUps(store, at + 4 * DAY), 0, "deadline passed");
  assert.equal(await queueFollowUps(store, at + 10 * 3600000), 0, "night in India");
  await brevo([ev("hardBounces", "2026-12-01T00:00:00Z")], () => syncTracking(store, ENV));
  assert.equal(await queueFollowUps(store, at), 0, "bounced address");
});

test("submitting after the reminder was queued stops it", async () => {
  const { store, at, A, app } = await setup();
  assert.equal(await queueFollowUps(store, at), 1);
  await A("/applications/app-000001", "PATCH", { status: "assignment-submitted" });
  assert.equal((await brevo([], () => processQueue(store, ENV))).length, 0);
  assert.equal((await app()).pending, null);
});

test("cancelling a queued reminder keeps it cancelled and leaves screening alone", async () => {
  const { store, at, A, app } = await setup({ screening: { action: "keep" } });
  assert.equal(await queueFollowUps(store, at), 1);
  await A("/applications/app-000001/cancel-action", "POST");
  const a = await app();
  assert.deepEqual([a.pending, a.followup.status, a.screening.overridden], [null, "cancelled", undefined]);
  assert.equal(await queueFollowUps(store, at), 0);
});

test("a reminder that keeps failing is given up on, not queued forever", async () => {
  const { store, at, app } = await setup();
  assert.equal(await queueFollowUps(store, at), 1);
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ message: "nope" }, { status: 400 });
  try { for (let i = 0; i < 5; i++) await processQueue(store, ENV); } finally { globalThis.fetch = real; }
  assert.equal((await app()).followup.status, "failed");
  assert.equal((await app()).pending, null);
  assert.equal(await queueFollowUps(store, at), 0);
});

test("manual follow-up: sends, then waits 24 h; refused once submitted", async () => {
  const { A } = await setup({}, { followUp: false });
  const sent = await brevo([], async () => {
    assert.equal((await A("/applications/app-000001/send-followup", "POST")).status, 200);
    assert.equal((await A("/applications/app-000001/send-followup", "POST")).status, 409);
  });
  assert.equal(sent.length, 1);
  const b = await setup({ status: "assignment-submitted" });
  assert.equal((await b.A("/applications/app-000001/send-followup", "POST")).status, 409);
});

test("a second follow-up keeps the first on record", async () => {
  const { A, app } = await setup({ followup: { status: "sent", sentAt: "2026-12-01T06:00:00Z", messageId: "<f1@brevo>", manual: false } });
  await brevo([], async () => { assert.equal((await A("/applications/app-000001/send-followup", "POST")).status, 200); });
  const f = (await app()).followup;
  assert.deepEqual([f.messageId, f.previous.map((m) => m.messageId)], ["<new1@brevo>", ["<f1@brevo>"]]);
});

test("resend only when the first copy failed, to the corrected address", async () => {
  const { store, A, app } = await setup();
  const go = (body) => A("/applications/app-000001/send-assignment", "POST", body);
  assert.equal((await go({ resend: true })).status, 409, "not known to have failed");
  await brevo([ev("hardBounces", "2026-12-01T00:00:00Z")], () => syncTracking(store, ENV));
  assert.equal((await go({})).status, 409);
  assert.equal((await go({ resend: true, email: "nope" })).status, 400);
  const sent = await brevo([], async () => { assert.equal((await go({ resend: true, email: "Asha@y.com" })).status, 200); });
  assert.equal(sent[0].to[0].email, "asha@y.com");
  const a = await app();
  assert.equal(a.assignment.status, "sent");
  assert.equal(a.assignment.messageId, "<new1@brevo>");
  assert.deepEqual(a.assignment.previous.map((m) => [m.to, m.messageId]), [["a@x.com", "<m1@brevo>"]], "the bounced copy stays on record");
});

test("reminder settings are validated; preview includes the follow-up", async () => {
  const { A } = await setup();
  assert.equal((await A("/assignments/hardware", "PUT", { followUp: true, followUpDaysBefore: 12, deadlineDays: 12 })).status, 400);
  assert.equal((await A("/assignments/hardware", "PUT", { followUp: true, followUpDaysBefore: 2 })).status, 200);
  assert.match((await (await A("/assignments/hardware/preview")).json()).followup.subject, /Reminder/);
});

test("the deadline day itself is not late; the hourly job survives a Brevo outage", async () => {
  assert.equal(deadlinePassed("2026-12-20T06:00:00Z", Date.parse("2026-12-20T18:00:00Z")), false);
  assert.equal(deadlinePassed("2026-12-20T06:00:00Z", Date.parse("2026-12-20T19:00:00Z")), true);
  const { store } = await setup({}, { followUp: false });
  let r;
  await brevo(Response.json({}, { status: 500 }), async () => { r = await hourly(store, ENV); });
  assert.match(r.trackingError, /500/);
});

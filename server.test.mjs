import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { MailKite } from "mailkite";
import { verifySignature } from "./raw-server.mjs";
import { decodeField, deriveTrust } from "./sendgrid-contrast/handler.mjs";

const SECRET = "whsec_test";
const body = JSON.stringify({ type: "email.received" });
const t = 1_750_000_000_000; // ms since epoch — the unit MailKite signs with
const sign = (secret, ts, raw) =>
  `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")}`;

test("accepts a valid signature within tolerance", () => {
  assert.equal(verifySignature(sign(SECRET, t, body), body, SECRET, t + 10_000), true);
});

test("rejects a wrong secret", () => {
  assert.equal(verifySignature(sign("whsec_other", t, body), body, SECRET, t + 10_000), false);
});

test("rejects a tampered body", () => {
  assert.equal(verifySignature(sign(SECRET, t, body), body + " ", SECRET, t + 10_000), false);
});

test("rejects a stale timestamp (replay)", () => {
  assert.equal(verifySignature(sign(SECRET, t, body), body, SECRET, t + 3_600_000), false);
});

test("rejects malformed headers", () => {
  assert.equal(verifySignature("v1=deadbeef", body, SECRET, t), false);
  assert.equal(verifySignature(undefined, body, SECRET, t), false);
});

test("SDK and raw implementations agree on a fresh valid signature", () => {
  const nowMs = Date.now();
  const header = sign(SECRET, nowMs, body);
  assert.equal(MailKite.verifyWebhook(header, body, SECRET), true);
  assert.equal(verifySignature(header, body, SECRET, nowMs), true);
  assert.equal(MailKite.verifyWebhook(header, body + "x", SECRET), false);
});

// ── The SendGrid Inbound Parse contrast, made concrete ───────────────────────
// MailKite hands the agent decoded UTF-8 text and one normalized event.auth verdict.
// SendGrid Inbound Parse hands you a multipart form with a `charsets` map and raw
// per-mechanism SPF/dkim strings and no DMARC field (sendgrid-contrast/handler.mjs).
// These two tests make both chores concrete: the charset re-decode you must run before
// the body is even readable, and the trust verdict you must fold together yourself.

test("SendGrid charsets: the naive UTF-8 read mojibakes a latin-1 body; decodeField fixes it", () => {
  // A sender's body in iso-8859-1 — "£" is a single byte (0xA3). SendGrid preserves it in
  // the form field and names the charset in the `charsets` map, but leaves the decode to you.
  const original = "Total is £5, code 481920.";
  const wireField = Buffer.from(original, "latin1").toString("binary"); // what Inbound Parse delivers
  const fields = { text: wireField, charsets: JSON.stringify({ text: "iso-8859-1" }) };

  // The naive `req.body.text` path: read those bytes as UTF-8 → the £ byte is invalid → mojibake.
  const naive = Buffer.from(wireField, "binary").toString("utf8");
  assert.notEqual(naive, original); // a corrupted body == a corrupted prompt for an agent

  // Honor the charsets map and the body is readable again — for every non-UTF-8 field.
  assert.equal(decodeField(fields, "text"), original);
});

test("SendGrid trust: SPF/dkim are per-mechanism strings and there is NO DMARC verdict to read", () => {
  // What Inbound Parse actually delivers: SPF/dkim as strings, and no `dmarc` field at all.
  const passing = { SPF: "pass", dkim: "pass" };
  const trust = deriveTrust(passing);
  assert.equal(trust.spf, true);
  assert.equal(trust.dkim, true);
  assert.equal(trust.dmarc, undefined); // there is no DMARC verdict in the payload — you derive it

  // And the strings aren't booleans: a "softfail" is truthy, so `if (fields.SPF)` trusts it.
  assert.equal(Boolean("softfail"), true);           // the naive check passes a soft failure
  assert.equal(deriveTrust({ SPF: "softfail" }).spf, false); // folding it yourself is the fix
});

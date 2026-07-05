// CONTRAST (not the MailKite path — a faithful sketch of the SendGrid Inbound Parse one).
// SendGrid Inbound Parse POSTs multipart/form-data, NOT JSON. Each POST carries the parsed
// fields (to, from, subject, text, html, headers, SPF, dkim, sender_ip, attachments…) as
// form parts, PLUS a `charsets` field: a JSON map of field name → character set. SendGrid
// decodes the headers for you but leaves each body field in whatever charset the sender
// used, so re-decoding it to UTF-8 is your code's job. Skip it and a `£` arrives as `Â£`
// and a Japanese body as mojibake — which for an agent is a corrupted PROMPT, not just a
// corrupted display. And there is NO normalized auth verdict: SendGrid hands you raw `SPF`
// and `dkim` strings (per-mechanism results like "pass" / "softfail") and a `headers` blob,
// but no single DMARC pass/fail — you fold a trust decision together yourself.
//
// In a real Express app the multipart parse is `multer().any()` and the charset re-decode
// is `iconv-lite`; here we lean on Node's built-in Buffer + TextDecoder so the contrast is
// dependency-free and testable. See ../server.mjs for the one field (event.auth, already
// UTF-8) that replaces all of this, and ../server.test.mjs for the tests where both chores
// bite: the charset dance and the missing DMARC verdict.

// SendGrid leaves each text field in the sender's charset and tells you which one in the
// `charsets` map, e.g. {"subject":"UTF-8","text":"iso-8859-1"}. The field arrives as its
// raw bytes preserved in a binary (latin1) string; read it as UTF-8 and you get mojibake.
// Re-decode it from its real charset before anything downstream — including your model —
// touches it.
export function decodeField(fields, name) {
  const raw = fields[name];
  if (raw == null) return raw;
  let charsets = {};
  try { charsets = JSON.parse(fields.charsets || "{}"); } catch { /* keep {} */ }
  const cs = charsets[name];
  if (!cs || cs.toUpperCase() === "UTF-8") return raw;
  // Recover the original bytes from the binary string, then decode with the real charset.
  return new TextDecoder(cs).decode(Buffer.from(raw, "binary"));
}

// Fold SendGrid's raw auth fields into a single trust decision — the work event.auth
// removes. `SPF` and `dkim` are per-mechanism strings ("pass" / "fail" / "softfail" /
// "none"), so a bare truthiness check is wrong (a "softfail" string is truthy). And there
// is NO `dmarc` field in the payload at all: DMARC has to be grepped out of the `headers`
// blob (inheriting every relay-format quirk that makes that a shaky basis for trust) or it
// simply doesn't exist. `dmarc: undefined` here is the honest state of what SendGrid gives.
export function deriveTrust(fields) {
  const norm = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
  const spf = norm(fields.SPF) === "pass";
  const dkim = norm(fields.dkim) === "pass";
  const ar = String(fields.headers ?? "");
  const dmarc = /dmarc=pass/i.test(ar) ? true : /dmarc=/i.test(ar) ? false : undefined;
  return { spf, dkim, dmarc };
}

// A SendGrid Inbound Parse handler: re-decode the body per `charsets`, fold a trust verdict
// out of the raw SPF/dkim fields, run the agent, then reply through the *separate* v3
// mail/send API (In-Reply-To / References are yours to set for threading). The POST itself
// is unsigned — you guard the endpoint (hard-to-guess URL / IP allowlist) on your own.
export async function handleSendGridInbound(fields, { runAgent, sendMail }) {
  const task = decodeField(fields, "text") ?? "";   // only now is the body safe to feed a model
  const from = decodeField(fields, "from");
  const trust = deriveTrust(fields);                 // <-- the work event.auth removes

  const answer = await runAgent({
    task,
    from,
    // dmarc may be undefined — no verdict was handed to you, so you own the policy.
    trusted: trust.spf && trust.dmarc === true,
  });

  // Reply is a different product surface (the v3 mail/send API); set threading headers yourself.
  await sendMail({ to: from, ...answer });
  return { task, from, trust };
}

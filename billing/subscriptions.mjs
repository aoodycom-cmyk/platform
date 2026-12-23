// Server-side ledger. Never accept a checkout redirect or a browser-submitted
// object as payment. The adapter must re-read the canonical event from its
// provider and normalize it before a ledger transaction is started. It must
// return owner and planId from server-controlled checkout metadata, never
// from the incoming request. All period boundaries are Unix milliseconds.
// db is a dedicated SQLite connection supplied by the host (in-memory in CI).
export function subscriptionLedger({ db, provider, plan, now = Date.now }) {
  const { priceMinor, currency, id: planId } = plan || {};
  if (!validId(planId) || !Number.isSafeInteger(priceMinor) || priceMinor <= 0 ||
      typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) || typeof provider?.readEvent !== "function") {
    throw new Error("BILLING_SETUP_REQUIRED");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, plan TEXT NOT NULL, price INTEGER NOT NULL,
      currency TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY, subscription TEXT NOT NULL, payment TEXT NOT NULL UNIQUE,
      amount INTEGER NOT NULL, currency TEXT NOT NULL, starts INTEGER NOT NULL, ends INTEGER NOT NULL,
      refunded INTEGER NOT NULL DEFAULT 0, UNIQUE (subscription, starts)
    );
    CREATE TABLE IF NOT EXISTS billing_events (
      id TEXT PRIMARY KEY, subscription TEXT NOT NULL, seq INTEGER NOT NULL, normalized TEXT NOT NULL,
      UNIQUE (subscription, seq)
    );
  `);
  function subscription(id) {
    return db.prepare("SELECT * FROM subscriptions WHERE id=?").get(id);
  }
  // Called only after trusted checkout creation. Pricing is server-selected.
  function bind({ owner, subscriptionId }) {
    if (!validId(owner) || !validId(subscriptionId)) throw new Error("INVALID_ACCOUNT");
    db.prepare("INSERT OR IGNORE INTO subscriptions(id,owner,plan,price,currency) VALUES(?,?,?,?,?)")
      .run(subscriptionId, owner, planId, priceMinor, currency);
    const sub = subscription(subscriptionId);
    if (sub.owner !== owner || sub.plan !== planId || sub.price !== priceMinor || sub.currency !== currency) {
      throw new Error("SUBSCRIPTION_ALREADY_BOUND");
    }
  }
  function status(owner, at = now()) {
    if (!validId(owner) || !Number.isSafeInteger(at)) throw new Error("INVALID_ACCOUNT");
    const paid = db.prepare(`SELECT i.ends, s.cancelled FROM invoices i
      JOIN subscriptions s ON s.id=i.subscription WHERE s.owner=? AND s.plan=?
      AND i.starts<=? AND i.ends>? AND i.refunded=0 ORDER BY i.ends DESC LIMIT 1`).get(owner,planId,at,at);
    return { active: Boolean(paid), paidThrough: paid?.ends ?? null, renews: Boolean(paid && !paid.cancelled) };
  }
  function invoices(owner) {
    if (!validId(owner)) throw new Error("INVALID_ACCOUNT");
    return db.prepare(`SELECT i.id, i.amount, i.currency, i.starts, i.ends, i.refunded FROM invoices i
      JOIN subscriptions s ON s.id=i.subscription WHERE s.owner=? AND s.plan=? ORDER BY i.starts`).all(owner,planId);
  }
  async function reconcile(eventId) {
    if (!validId(eventId)) throw new Error("INVALID_EVENT");
    const event = await provider.readEvent(eventId);
    if (event?.id !== eventId || !validId(event.subscriptionId) || !validId(event.owner) ||
        !validId(event.planId) || !Number.isSafeInteger(event.sequence) || event.sequence < 1) {
      throw new Error("UNCONFIRMED_EVENT");
    }
    const { subscriptionId, sequence, kind, invoice, payment, amount, currency: unit, starts, ends } = event;
    if (!["paid","declined","cancelled","refunded"].includes(kind)) throw new Error("UNSUPPORTED_EVENT");
    db.exec("BEGIN IMMEDIATE");
    try {
      const sub = subscription(subscriptionId);
      if (!sub || sub.plan !== planId) throw new Error("UNKNOWN_SUBSCRIPTION");
      if (event.owner !== sub.owner || event.planId !== sub.plan) throw new Error("SUBSCRIPTION_MISMATCH");
      const monetary = kind === "paid" || kind === "refunded";
      if (monetary && (!validId(invoice) || !validId(payment) || amount !== sub.price || unit !== sub.currency)) {
        throw new Error("INVOICE_MISMATCH");
      }
      if (kind === "paid" || (kind === "refunded" && (starts != null || ends != null))) {
        if (!Number.isSafeInteger(starts) || !Number.isSafeInteger(ends) || starts < 0 || ends <= starts) throw new Error("INVALID_PERIOD");
      }
      // Declines and cancellations carry no invoice data. Do not retain
      // provider response objects in optional fields on those events.
      const normalized = JSON.stringify(monetary
        ? [subscriptionId,sequence,kind,invoice,payment,amount,unit,starts,ends]
        : [subscriptionId,sequence,kind]);
      const seen = db.prepare("SELECT normalized FROM billing_events WHERE id=?").get(eventId);
      if (seen && seen.normalized !== normalized) throw new Error("EVENT_CONFLICT");
      if (!seen) {
        if (sequence !== sub.seq + 1) throw new Error("REPLAY_IN_ORDER");
        if (kind === "paid") {
          if (sub.cancelled) throw new Error("SUBSCRIPTION_CANCELLED");
          const previous = db.prepare("SELECT MAX(ends) AS end FROM invoices WHERE subscription=?").get(subscriptionId);
          if (previous.end != null && starts < previous.end) throw new Error("OVERLAPPING_INVOICE");
          db.prepare("INSERT INTO invoices(id,subscription,payment,amount,currency,starts,ends) VALUES(?,?,?,?,?,?,?)")
            .run(invoice,subscriptionId,payment,amount,unit,starts,ends);
        } else if (kind === "refunded") {
          const update = db.prepare(`UPDATE invoices SET refunded=1 WHERE id=? AND payment=? AND subscription=?
            AND amount=? AND currency=? AND refunded=0 AND (? IS NULL OR (starts=? AND ends=?))`)
            .run(invoice,payment,subscriptionId,amount,unit,starts ?? null,starts ?? null,ends ?? null);
          if (update.changes !== 1) throw new Error("REFUND_MISMATCH");
        }
        // Cancellation ends renewal only. Declined renewals never add time.
        db.prepare("UPDATE subscriptions SET seq=?,cancelled=? WHERE id=?")
          .run(sequence,kind === "cancelled" ? 1 : sub.cancelled,subscriptionId);
        db.prepare("INSERT INTO billing_events VALUES(?,?,?,?)").run(eventId,subscriptionId,sequence,normalized);
      }
      db.exec("COMMIT");
      return { duplicate: Boolean(seen) };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return { bind, reconcile, status, invoices };
}

function validId(v) {
  return typeof v === "string" && /^[A-Za-z0-9_:.~-]{1,150}$/.test(v);
}

export { validId as isBillingId };

"use strict";

// F04C: only explicit rejections are retried. Ambiguous sends are quarantined.
const RATE_ERRORS = new Set([
  "messaging/message-rate-exceeded",
  "messaging/device-message-rate-exceeded",
  "messaging/topics-message-rate-exceeded"
]);
const PERMANENT_ERRORS = new Set([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered",
  "messaging/mismatched-credential",
  "messaging/invalid-argument",
  "messaging/invalid-recipient",
  "messaging/invalid-payload"
]);
const MAX_ATTEMPTS = 5;

function classify(error, attempt) {
  const code = typeof error?.code === "string" ? error.code : "UNKNOWN";
  if (RATE_ERRORS.has(code)) {
    if (attempt >= MAX_ATTEMPTS) return { state: "failed", code };
    return { state: "retryable", code, delay: Math.min(60 * 2 ** (attempt - 1), 900) };
  }
  if (PERMANENT_ERRORS.has(code)) return { state: "failed", code };
  return { state: "uncertain", code };
}

function createNotificationDeliveries(pool) {
  async function expireStale(kind) {
    const result = await pool.query(`
      UPDATE public.notification_deliveries
      SET state = 'uncertain', last_error_code = 'STALE_SENDING', updated_at = NOW()
      WHERE kind = $1 AND state = 'sending'
        AND attempt_started_at < NOW() - INTERVAL '30 minutes'
    `, [kind]);
    if (result.rowCount) console.warn("[REMINDER STALE]", kind, result.rowCount);
  }

  async function claim(key, kind) {
    const result = await pool.query(`
      INSERT INTO public.notification_deliveries AS d
        (reminder_key, kind, state, attempt_count, attempt_started_at)
      VALUES ($1, $2, 'sending', 1, NOW())
      ON CONFLICT (reminder_key) DO UPDATE SET
        state = 'sending', attempt_count = d.attempt_count + 1,
        attempt_started_at = NOW(), updated_at = NOW(),
        next_attempt_at = NULL, last_error_code = NULL
      WHERE d.kind = EXCLUDED.kind AND d.attempt_count < $3
        AND (d.state = 'pending' OR
          (d.state = 'retryable' AND d.next_attempt_at <= NOW()))
      RETURNING id, attempt_count
    `, [key, kind, MAX_ATTEMPTS]);
    return result.rows[0];
  }

  async function finish(claimed, state, code = null, messageId = null, delay = null) {
    const result = await pool.query(`
      UPDATE public.notification_deliveries
      SET state = $3, last_error_code = $4, fcm_message_id = $5,
          next_attempt_at = CASE WHEN $6::integer IS NULL THEN NULL
            ELSE NOW() + $6::integer * INTERVAL '1 second' END,
          accepted_at = CASE WHEN $3 = 'accepted' THEN NOW() ELSE NULL END,
          updated_at = NOW()
      WHERE id = $1 AND attempt_count = $2
        AND (state = 'sending' OR
          (state = 'uncertain' AND last_error_code = 'STALE_SENDING'))
      RETURNING id
    `, [claimed.id, claimed.attempt_count, state, code, messageId, delay]);
    if (!result.rowCount) throw new Error("REMINDER_STATE_NOT_SAVED");
  }

  async function reserveLegacy(legacy) {
    const result = await pool.query(`
      INSERT INTO public.membership_reminder_logs
        (user_id, company_id, membership_end, reminder_days)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (user_id, company_id, membership_end, reminder_days)
        DO NOTHING RETURNING id
    `, legacy);
    return result.rows[0]?.id;
  }

  async function deliver({ key, kind, legacy, send }) {
    const claimed = await claim(key, kind);
    if (!claimed) {
      const existing = await pool.query(`
        SELECT state FROM public.notification_deliveries WHERE reminder_key = $1
      `, [key]);
      return { state: existing.rows[0]?.state || "skipped", sentNow: false };
    }

    let legacyId;
    if (kind === "membership") {
      // Retain the existing uniqueness guard for historical rows and old workers.
      legacyId = await reserveLegacy(legacy);
      if (!legacyId) {
        await finish(claimed, "uncertain", "LEGACY_RESERVATION_EXISTS");
        return { state: "uncertain", sentNow: false };
      }
    }

    let messageId;
    try {
      messageId = await send();
    } catch (error) {
      const result = classify(error, claimed.attempt_count);
      if (legacyId && result.state === "retryable") {
        // Release only a reservation made by this attempt after explicit rejection.
        // If cleanup fails, leave sending; the stale sweep will quarantine it.
        try {
          await pool.query(`DELETE FROM public.membership_reminder_logs WHERE id = $1`, [legacyId]);
        } catch (cleanupError) {
          console.error("[MEMBERSHIP REMINDER CLEANUP ERROR]", {
            logId: legacyId, code: cleanupError.code || "UNKNOWN"
          });
          throw cleanupError;
        }
      }
      await finish(claimed, result.state, result.code, null, result.delay ?? null);
      console.warn("[REMINDER RESULT]", kind, key, result.state, result.code);
      return { state: result.state, sentNow: false };
    }

    // Deliberately outside the send catch: a DB failure is not a Firebase rejection.
    try {
      await finish(claimed, "accepted", null, messageId);
    } catch (dbError) {
      console.error("[REMINDER ACCEPTED DB ERROR]", {
        kind, key, messageId, code: dbError.code || "UNKNOWN"
      });
      throw dbError;
    }
    return { state: "accepted", sentNow: true };
  }

  return { deliver, expireStale };
}

module.exports = { createNotificationDeliveries, classify };

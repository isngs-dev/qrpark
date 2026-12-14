-- PASS-2c: pay at the desk, pass payments through the server's gateway (Paystack or
-- Monnify), the admin's test email. docs/schema.md describes every rule below.
-- Forward-only and additive: new enum values, one new enum and column (with a default
-- that is true of every existing row), one column made nullable for a new kind only,
-- and rules widened for Paystack PASS payments only. Existing rows are not changed.
--
--   pass_pay_link_via            new: EMAIL | DESK; pass_pay_link.via (default EMAIL)
--   pass_pay_link_revoke_reason  + CHECKOUT_STOPPED
--   email_kind                   + MAIL_TEST; email_message.pass_id NULL exactly for it
--   audit_action                 + PASS_DESK_PAY_OPENED, PASS_DESK_PAY_STOPPED,
--                                  PASS_PAYMENT_CHECK_ASKED, MAIL_TEST_SENT
--   payment                      a Paystack PASS payment may be ONLINE (then CARD or
--                                TRANSFER when confirmed) and may go on the attention
--                                list; an online pass payment is confirmed only with ITS
--                                OWN gateway's stored answer. Ticket payments: unchanged.
--
-- ALTER TYPE ... ADD VALUE inside the migration's transaction: a new value cannot be
-- USED before the transaction commits, so every rule below compares as text (as 0010,
-- 0011 and 0012 do). Nothing in this file inserts a row with a new value.

-- 1. Prisma's own diff (unchanged) ------------------------------------------------------
-- CreateEnum
CREATE TYPE "pass_pay_link_via" AS ENUM ('EMAIL', 'DESK');

-- AlterEnum
ALTER TYPE "audit_action" ADD VALUE 'PASS_DESK_PAY_OPENED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_DESK_PAY_STOPPED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_PAYMENT_CHECK_ASKED';
ALTER TYPE "audit_action" ADD VALUE 'MAIL_TEST_SENT';

-- AlterEnum
ALTER TYPE "email_kind" ADD VALUE 'MAIL_TEST';

-- AlterEnum
ALTER TYPE "pass_pay_link_revoke_reason" ADD VALUE 'CHECKOUT_STOPPED';

-- AlterTable
ALTER TABLE "email_message" ALTER COLUMN "pass_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "pass_pay_link" ADD COLUMN     "via" "pass_pay_link_via" NOT NULL DEFAULT 'EMAIL';

-- 2. Email rows: only a test email has no pass ------------------------------------------
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_test_kind_check"
  CHECK (("kind"::text = 'MAIL_TEST') = ("pass_id" IS NULL));
-- A test email names no link and no payment.
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_test_bare_check"
  CHECK ("kind"::text <> 'MAIL_TEST' OR ("pass_pay_link_id" IS NULL AND "payment_id" IS NULL));

-- 3. A stopped checkout's link is revoked by an admin ------------------------------------
ALTER TABLE "pass_pay_link" DROP CONSTRAINT "pass_pay_link_revoked_check";
ALTER TABLE "pass_pay_link" ADD CONSTRAINT "pass_pay_link_revoked_check" CHECK (
  ("revoked_at" IS NULL) = ("revoked_reason" IS NULL)
  AND ("revoked_by" IS NULL OR "revoked_at" IS NOT NULL)
  AND ("revoked_reason" IS NULL OR "revoked_reason"::text NOT IN ('ADMIN', 'REPLACED', 'CHECKOUT_STOPPED') OR "revoked_by" IS NOT NULL)
);

-- The link guard, as 0011, plus: "via" never changes.
CREATE OR REPLACE FUNCTION "pass_pay_link_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  maker text;
  target record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a pass payment link is never deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT "role"::text INTO maker FROM "app_user" WHERE "id" = NEW."created_by";
    IF maker IS DISTINCT FROM 'ADMIN' THEN
      RAISE EXCEPTION 'pass payment link refused: only an ADMIN makes one' USING ERRCODE = 'check_violation';
    END IF;
    SELECT pp."status"::text AS status, pp."site_id", pa."cancelled_at" INTO target
      FROM "pass_period" pp JOIN "pass" pa ON pa."id" = pp."pass_id"
     WHERE pp."id" = NEW."pass_period_id" FOR UPDATE OF pp;
    IF target.site_id IS DISTINCT FROM NEW."site_id" THEN
      RAISE EXCEPTION 'pass payment link refused: the period is of another site' USING ERRCODE = 'check_violation';
    END IF;
    IF target.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'pass payment link refused: the pass is cancelled' USING ERRCODE = 'check_violation';
    END IF;
    IF target.status IS DISTINCT FROM 'UNPAID' THEN
      RAISE EXCEPTION 'pass payment link refused: the period is not waiting for payment' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."used_at" IS NOT NULL OR NEW."revoked_at" IS NOT NULL OR NEW."open_count" <> 0 OR NEW."first_opened_at" IS NOT NULL THEN
      RAISE EXCEPTION 'pass payment link refused: a new link is live and unopened' USING ERRCODE = 'check_violation';
    END IF;
    NEW."created_at" := now();
    NEW."expires_at" := now() + interval '24 hours';
    RETURN NEW;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."site_id" IS DISTINCT FROM OLD."site_id"
     OR NEW."pass_period_id" IS DISTINCT FROM OLD."pass_period_id" OR NEW."token_hash" IS DISTINCT FROM OLD."token_hash"
     OR NEW."created_by" IS DISTINCT FROM OLD."created_by" OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."expires_at" IS DISTINCT FROM OLD."expires_at" OR NEW."via"::text IS DISTINCT FROM OLD."via"::text THEN
    RAISE EXCEPTION 'pass payment link identity cannot change';
  END IF;
  IF OLD."used_at" IS NOT NULL OR OLD."revoked_at" IS NOT NULL THEN
    RAISE EXCEPTION 'a used or revoked pass payment link never changes';
  END IF;
  IF NEW."open_count" < OLD."open_count"
     OR (OLD."first_opened_at" IS NOT NULL AND NEW."first_opened_at" IS DISTINCT FROM OLD."first_opened_at") THEN
    RAISE EXCEPTION 'pass payment link: the open hint only grows';
  END IF;
  RETURN NEW;
END;
$$;

-- 4. Payments: a Paystack PASS payment is ONLINE until Paystack's verify confirms it ------
-- Was (0008): ONLINE and TRANSFER only on Monnify; a Paystack payment is CARD.
ALTER TABLE "payment" DROP CONSTRAINT "payment_method_provider_check";
ALTER TABLE "payment" ADD CONSTRAINT "payment_method_provider_check" CHECK (
  ("method"::text NOT IN ('ONLINE', 'TRANSFER') OR "provider" = 'MONNIFY' OR ("provider" = 'PAYSTACK' AND "pass_period_id" IS NOT NULL))
  AND ("provider" IS DISTINCT FROM 'PAYSTACK' OR "method"::text = 'CARD' OR "pass_period_id" IS NOT NULL)
);

-- Was (0008): attention only on Monnify payments. Now also on Paystack PASS payments.
ALTER TABLE "payment" DROP CONSTRAINT "payment_attention_check";
ALTER TABLE "payment" ADD CONSTRAINT "payment_attention_check" CHECK (
  ("attention_reason" IS NULL) = ("attention_at" IS NULL)
  AND ("attention_reason" IS NULL OR "provider" = 'MONNIFY' OR ("provider" = 'PAYSTACK' AND "pass_period_id" IS NOT NULL))
  AND ("attention_reason" IS NULL OR "status"::text NOT IN ('SUCCESS', 'DUPLICATE'))
  AND ("attention_amount_paid_kobo" IS NULL OR ("attention_reason" IS NOT NULL AND "attention_amount_paid_kobo" >= 0))
  AND ("attention_resolved_at" IS NULL) = ("attention_resolved_by" IS NULL)
  AND ("attention_resolved_at" IS NULL OR "attention_reason" IS NOT NULL)
  AND ("attention_note" IS NULL OR "attention_resolved_at" IS NOT NULL)
);

-- The payment guard, as 0009, plus: the method may move ONLINE -> CARD/TRANSFER on a
-- Paystack PASS payment too (same conditions: once, in the confirming update).
CREATE OR REPLACE FUNCTION "payment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  attention_changed boolean;
BEGIN
  IF NEW."ticket_id" IS DISTINCT FROM OLD."ticket_id" THEN RAISE EXCEPTION 'payment ticket_id cannot change'; END IF;
  IF NEW."pass_period_id" IS DISTINCT FROM OLD."pass_period_id" THEN RAISE EXCEPTION 'payment pass_period_id cannot change'; END IF;
  IF NEW."amount_kobo" IS DISTINCT FROM OLD."amount_kobo" THEN RAISE EXCEPTION 'payment amount_kobo cannot change'; END IF;
  -- TRANSFER-1: the method changes only ONLINE -> CARD or TRANSFER, once, on a
  -- Monnify payment (PASS-2c: or a Paystack PASS payment), in the same update
  -- that confirms it (SUCCESS or DUPLICATE).
  IF NEW."method" IS DISTINCT FROM OLD."method" THEN
    IF NOT (
      OLD."method"::text = 'ONLINE'
      AND NEW."method"::text IN ('CARD', 'TRANSFER')
      AND (OLD."provider" = 'MONNIFY' OR (OLD."provider" = 'PAYSTACK' AND OLD."pass_period_id" IS NOT NULL))
      AND OLD."status"::text NOT IN ('SUCCESS', 'DUPLICATE')
      AND NEW."status"::text IN ('SUCCESS', 'DUPLICATE')
    ) THEN
      RAISE EXCEPTION 'payment method cannot change (only ONLINE to CARD or TRANSFER, when its gateway confirms it)';
    END IF;
  END IF;
  IF NEW."reference" IS DISTINCT FROM OLD."reference" THEN RAISE EXCEPTION 'payment reference cannot change'; END IF;
  IF NEW."idempotency_key" IS DISTINCT FROM OLD."idempotency_key" THEN RAISE EXCEPTION 'payment idempotency_key cannot change'; END IF;
  IF NEW."operator_id" IS DISTINCT FROM OLD."operator_id" THEN RAISE EXCEPTION 'payment operator_id cannot change'; END IF;
  IF NEW."gate_id" IS DISTINCT FROM OLD."gate_id" THEN RAISE EXCEPTION 'payment gate_id cannot change'; END IF;
  IF NEW."device_ref" IS DISTINCT FROM OLD."device_ref" THEN RAISE EXCEPTION 'payment device_ref cannot change'; END IF;
  IF NEW."site_id" IS DISTINCT FROM OLD."site_id" THEN RAISE EXCEPTION 'payment site_id cannot change'; END IF;
  IF NEW."provider" IS DISTINCT FROM OLD."provider" THEN RAISE EXCEPTION 'payment provider cannot change'; END IF;
  IF OLD."gateway_reference" IS NOT NULL AND NEW."gateway_reference" IS DISTINCT FROM OLD."gateway_reference" THEN
    RAISE EXCEPTION 'payment gateway_reference cannot change once set';
  END IF;
  IF OLD."status"::text IN ('SUCCESS', 'DUPLICATE') AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'payment % is %: its status cannot change', OLD."id", OLD."status";
  END IF;

  -- TRANSFER-1: an attention mark (or its "handled" mark) is written on its
  -- own: it never moves the status, the paid time or the method.
  attention_changed :=
    NEW."attention_reason" IS DISTINCT FROM OLD."attention_reason"
    OR NEW."attention_at" IS DISTINCT FROM OLD."attention_at"
    OR NEW."attention_amount_paid_kobo" IS DISTINCT FROM OLD."attention_amount_paid_kobo"
    OR NEW."attention_resolved_at" IS DISTINCT FROM OLD."attention_resolved_at"
    OR NEW."attention_resolved_by" IS DISTINCT FROM OLD."attention_resolved_by"
    OR NEW."attention_note" IS DISTINCT FROM OLD."attention_note";
  IF attention_changed THEN
    IF NEW."status" IS DISTINCT FROM OLD."status" OR NEW."paid_at" IS DISTINCT FROM OLD."paid_at"
       OR NEW."method" IS DISTINCT FROM OLD."method" THEN
      RAISE EXCEPTION 'an attention mark cannot change a payment''s status, paid time or method';
    END IF;
    IF OLD."attention_resolved_at" IS NOT NULL THEN
      RAISE EXCEPTION 'payment % was handled off-system: its attention mark cannot change', OLD."id";
    END IF;
    IF OLD."attention_reason" IS NOT NULL AND NEW."attention_reason" IS NULL THEN
      RAISE EXCEPTION 'an attention mark cannot be removed';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- An online pass payment becomes SUCCESS or DUPLICATE only with ITS OWN gateway's stored
-- answer: Monnify's gateway_event, or Paystack's paystack_event (both written by the
-- settlement from the verify answer). Was (0011): Monnify only.
-- Paystack's answer must carry the settlement's mark qrpark_confirmed_by = 'verify': a webhook
-- body is stored with no mark, so the release before PASS-2c (which settles a Paystack payment
-- from its webhook) cannot settle a Paystack pass payment after a code-only rollback. coalesce:
-- with no mark the test must be false, never NULL (NOT NULL would let the row through).
CREATE OR REPLACE FUNCTION "payment_pass_online_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."pass_pay_link_id" IS DISTINCT FROM OLD."pass_pay_link_id" THEN
    RAISE EXCEPTION 'payment pass_pay_link_id cannot change';
  END IF;
  IF NEW."pass_period_id" IS NOT NULL AND NEW."method"::text <> 'CASH'
     AND NEW."status"::text IN ('SUCCESS', 'DUPLICATE') AND OLD."status"::text NOT IN ('SUCCESS', 'DUPLICATE')
     AND NOT ((NEW."provider" = 'MONNIFY' AND NEW."gateway_event" IS NOT NULL)
              OR (NEW."provider" = 'PAYSTACK' AND coalesce(NEW."paystack_event" ->> 'qrpark_confirmed_by', '') = 'verify')) THEN
    RAISE EXCEPTION 'pass payment % refused: an online pass payment is confirmed only with its own gateway''s verify answer', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

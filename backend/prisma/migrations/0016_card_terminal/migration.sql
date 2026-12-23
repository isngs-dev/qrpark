-- TERM-1: card payment on the Paystack terminal at a booth (docs/schema.md, "payment").
-- Forward-only and additive: new enum values, new NULL columns (two settings: one with a
-- default), new rules for the new kind only, and three existing rules widened for it. No
-- existing row changes. Nothing here makes a terminal payment possible by itself: the switch
-- (terminal_payments_enabled) is off.
--
-- THE TOP RULE, in the database: a terminal payment becomes SUCCESS or DUPLICATE only with
-- Paystack's own verify answer for ITS request stored on it, marked by the settlement
-- (qrpark_confirmed_by = 'verify'): paid, success, exactly our kobo, NGN, the payment's mode.
--
-- A value added to an enum cannot be USED before this transaction commits, so every rule
-- compares as text (as 0008, 0010 to 0013 do). An index predicate cannot (a cast of an enum to
-- text is not immutable), so the indexes use "terminal_id IS NOT NULL", which
-- payment_terminal_columns_check makes the same thing.

-- 1. Prisma's own diff ------------------------------------------------------------------
-- AlterEnum
ALTER TYPE "audit_action" ADD VALUE 'PAYMENT_TERMINAL_RESENT';
ALTER TYPE "audit_action" ADD VALUE 'GATE_TERMINAL_CHANGED';
ALTER TYPE "audit_action" ADD VALUE 'TERMINAL_SETTINGS_CHANGED';

-- AlterEnum
ALTER TYPE "payment_method" ADD VALUE 'TERMINAL';

-- AlterEnum
ALTER TYPE "payment_provider" ADD VALUE 'PAYSTACK_TERMINAL';

-- AlterTable
ALTER TABLE "gate" ADD COLUMN     "card_terminal_id" TEXT,
ADD COLUMN     "card_terminal_name" TEXT;

-- AlterTable
ALTER TABLE "payment" ADD COLUMN     "terminal_delivered_at" TIMESTAMPTZ(6),
ADD COLUMN     "terminal_event_id" TEXT,
ADD COLUMN     "terminal_id" TEXT,
ADD COLUMN     "terminal_mode" TEXT,
ADD COLUMN     "terminal_offline_ref" TEXT,
ADD COLUMN     "terminal_pushed_at" TIMESTAMPTZ(6),
ADD COLUMN     "terminal_request_id" TEXT;

-- AlterTable
ALTER TABLE "site_setting" ADD COLUMN     "terminal_customer_code" TEXT,
ADD COLUMN     "terminal_payments_enabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "gate_site_id_card_terminal_id_key" ON "gate"("site_id", "card_terminal_id");

-- 2. Settings and booths ----------------------------------------------------------------
ALTER TABLE "site_setting" ADD CONSTRAINT "site_setting_terminal_check" CHECK (
  ("terminal_customer_code" IS NULL OR "terminal_customer_code" ~ '^CUS_[A-Za-z0-9]{1,60}$')
  AND (NOT "terminal_payments_enabled" OR "terminal_customer_code" IS NOT NULL)
);
ALTER TABLE "gate" ADD CONSTRAINT "gate_card_terminal_check" CHECK (
  ("card_terminal_id" IS NULL OR ("direction"::text = 'BOOTH' AND "card_terminal_id" ~ '^[A-Za-z0-9_-]{1,40}$'))
  AND ("card_terminal_name" IS NULL OR ("card_terminal_id" IS NOT NULL AND char_length("card_terminal_name") BETWEEN 1 AND 100))
);

-- 3. Which columns a terminal payment has, and nobody else --------------------------------
ALTER TABLE "payment" ADD CONSTRAINT "payment_terminal_columns_check" CHECK (
  CASE WHEN "provider"::text IS NOT DISTINCT FROM 'PAYSTACK_TERMINAL' THEN
    "ticket_id" IS NOT NULL
    AND "terminal_id" IS NOT NULL AND "terminal_id" ~ '^[A-Za-z0-9_-]{1,40}$'
    AND "terminal_mode" IS NOT NULL AND "terminal_mode" IN ('test', 'live')
    AND "authorization_url" IS NULL AND "access_code" IS NULL
    AND "paystack_event" IS NULL AND "paystack_paid_at" IS NULL
  ELSE
    "terminal_id" IS NULL AND "terminal_mode" IS NULL AND "terminal_request_id" IS NULL
    AND "terminal_offline_ref" IS NULL AND "terminal_pushed_at" IS NULL
    AND "terminal_event_id" IS NULL AND "terminal_delivered_at" IS NULL
  END
);
-- The request is saved whole: code, id and offline reference together (terminal payments only:
-- a Monnify payment has a gateway_reference and none of the others).
ALTER TABLE "payment" ADD CONSTRAINT "payment_terminal_request_check" CHECK (
  "terminal_id" IS NULL OR (
    ("gateway_reference" IS NULL) = ("terminal_request_id" IS NULL)
    AND ("gateway_reference" IS NULL) = ("terminal_offline_ref" IS NULL)
  )
);
-- Never pushed before the request is saved; no event and no delivery without a push.
ALTER TABLE "payment" ADD CONSTRAINT "payment_terminal_push_check" CHECK (
  ("terminal_pushed_at" IS NULL OR "gateway_reference" IS NOT NULL)
  AND (("terminal_event_id" IS NULL AND "terminal_delivered_at" IS NULL) OR "terminal_pushed_at" IS NOT NULL)
);

-- 4. One request, one payment; one PENDING payment per terminal ----------------------------
CREATE UNIQUE INDEX "payment_terminal_request_key" ON "payment" ("gateway_reference") WHERE "terminal_id" IS NOT NULL;
CREATE UNIQUE INDEX "payment_one_pending_per_terminal" ON "payment" ("terminal_id") WHERE "status" = 'PENDING' AND "terminal_id" IS NOT NULL;

-- 5. Existing rules, widened for the new kind only -----------------------------------------
-- As 0013, plus: TERMINAL if and only if PAYSTACK_TERMINAL.
ALTER TABLE "payment" DROP CONSTRAINT "payment_method_provider_check";
ALTER TABLE "payment" ADD CONSTRAINT "payment_method_provider_check" CHECK (
  ("method"::text NOT IN ('ONLINE', 'TRANSFER') OR "provider"::text = 'MONNIFY' OR ("provider"::text = 'PAYSTACK' AND "pass_period_id" IS NOT NULL))
  AND ("provider"::text IS DISTINCT FROM 'PAYSTACK' OR "method"::text = 'CARD' OR "pass_period_id" IS NOT NULL)
  AND (("method"::text = 'TERMINAL') = ("provider"::text IS NOT DISTINCT FROM 'PAYSTACK_TERMINAL'))
);

-- As 0008, plus the terminal's own answer.
ALTER TABLE "payment" DROP CONSTRAINT "payment_duplicate_check";
ALTER TABLE "payment" ADD CONSTRAINT "payment_duplicate_check" CHECK (
  "status"::text <> 'DUPLICATE' OR (
    "method"::text IN ('CARD', 'TRANSFER', 'TERMINAL') AND (
      ("provider"::text = 'PAYSTACK' AND "paystack_event" IS NOT NULL)
      OR ("provider"::text IN ('MONNIFY', 'PAYSTACK_TERMINAL') AND "gateway_event" IS NOT NULL)
    )
  )
);

-- As 0013, plus terminal payments.
ALTER TABLE "payment" DROP CONSTRAINT "payment_attention_check";
ALTER TABLE "payment" ADD CONSTRAINT "payment_attention_check" CHECK (
  ("attention_reason" IS NULL) = ("attention_at" IS NULL)
  AND ("attention_reason" IS NULL OR "provider"::text IN ('MONNIFY', 'PAYSTACK_TERMINAL') OR ("provider"::text = 'PAYSTACK' AND "pass_period_id" IS NOT NULL))
  AND ("attention_reason" IS NULL OR "status"::text NOT IN ('SUCCESS', 'DUPLICATE'))
  AND ("attention_amount_paid_kobo" IS NULL OR ("attention_reason" IS NOT NULL AND "attention_amount_paid_kobo" >= 0))
  AND ("attention_resolved_at" IS NULL) = ("attention_resolved_by" IS NULL)
  AND ("attention_resolved_at" IS NULL OR "attention_reason" IS NOT NULL)
  AND ("attention_note" IS NULL OR "attention_resolved_at" IS NOT NULL)
);

-- 6. The terminal guard, beside payment_guard (0013, unchanged: method, provider, amount and
--    gateway_reference are frozen there) -----------------------------------------------------
CREATE FUNCTION "payment_terminal_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."terminal_id" IS DISTINCT FROM OLD."terminal_id" OR NEW."terminal_mode" IS DISTINCT FROM OLD."terminal_mode" THEN
      RAISE EXCEPTION 'payment_terminal_guard: the terminal and the mode of a payment cannot change';
    END IF;
    IF (OLD."terminal_request_id" IS NOT NULL AND NEW."terminal_request_id" IS DISTINCT FROM OLD."terminal_request_id")
       OR (OLD."terminal_offline_ref" IS NOT NULL AND NEW."terminal_offline_ref" IS DISTINCT FROM OLD."terminal_offline_ref") THEN
      RAISE EXCEPTION 'payment_terminal_guard: the request of a payment cannot change once set';
    END IF;
    IF OLD."terminal_pushed_at" IS NOT NULL AND NEW."terminal_pushed_at" IS NULL THEN
      RAISE EXCEPTION 'payment_terminal_guard: a push is never cleared';
    END IF;
  END IF;

  IF NEW."provider"::text IS DISTINCT FROM 'PAYSTACK_TERMINAL' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NEW."status"::text <> 'PENDING' THEN
    RAISE EXCEPTION 'payment_terminal_guard: a terminal payment starts PENDING' USING ERRCODE = 'check_violation';
  END IF;
  -- coalesce: a missing field makes the test NULL, and NOT NULL would let the row through.
  -- Comparing as jsonb keeps the type: "50000" (text) is not 50000, "true" is not true.
  IF NEW."status"::text IN ('SUCCESS', 'DUPLICATE') AND NOT coalesce(
       NEW."gateway_event" ->> 'qrpark_confirmed_by' = 'verify'
       AND NEW."gateway_event" ->> 'request_code' = NEW."gateway_reference"
       AND NEW."gateway_event" ->> 'id' = NEW."terminal_request_id"
       AND NEW."gateway_event" -> 'paid' = 'true'::jsonb
       AND NEW."gateway_event" ->> 'status' = 'success'
       AND NEW."gateway_event" -> 'amount' = to_jsonb(NEW."amount_kobo")
       AND NEW."gateway_event" ->> 'currency' = 'NGN'
       AND NEW."gateway_event" ->> 'domain' = NEW."terminal_mode",
     false) THEN
    RAISE EXCEPTION 'payment_terminal_guard: a terminal payment is confirmed only by Paystack''s verify answer for its own request, paid in full'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "payment_terminal_guard" BEFORE INSERT OR UPDATE ON "payment"
  FOR EACH ROW EXECUTE FUNCTION "payment_terminal_guard"();

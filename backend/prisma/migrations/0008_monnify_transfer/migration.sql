-- TRANSFER-1: one Monnify checkout offering card and bank transfer together
-- (decision of 2026-12-09); the customer chooses.
--
-- A Monnify payment starts as method ONLINE (the customer has not chosen
-- yet). When Monnify's VERIFY answer confirms it, the method becomes CARD or
-- TRANSFER from Monnify's own paymentMethod, in the same update that makes
-- it SUCCESS or DUPLICATE, once. Money Monnify reports that is not ours to
-- accept (part or over payment, a wrong amount, a method we did not offer, a
-- reversal, a rejected transfer) is marked for attention: never PAID, never
-- revenue, and the mark never changes the payment's status or amount.
--
-- New enum values are compared as text here (as 0003 did for DUPLICATE): a
-- value added in this migration cannot be used as an enum literal before it
-- commits.

-- 1. New values ----------------------------------------------------------------
ALTER TYPE "payment_method" ADD VALUE 'ONLINE';
ALTER TYPE "payment_method" ADD VALUE 'TRANSFER';
ALTER TYPE "audit_action" ADD VALUE 'PAYMENT_ATTENTION_HANDLED';

CREATE TYPE "payment_attention_reason" AS ENUM (
  'PART_PAYMENT',       -- Monnify received less than our amount
  'OVER_PAYMENT',       -- Monnify received more than our amount
  'AMOUNT_MISMATCH',    -- PAID, but not our exact amount, currency or reference
  'UNEXPECTED_METHOD',  -- money received by a method we did not offer, or unreadable
  'REVERSED',           -- Monnify reports the payment reversed
  'REJECTED'            -- Monnify's signed REJECTED_PAYMENT webhook
);

-- 2. The transfer window ------------------------------------------------------
-- How long a PENDING Monnify payment blocks its operator before it is
-- ABANDONED (unless Monnify confirms it first). Monnify's account lives 40
-- minutes; the late check runs until 45 minutes after creation.
ALTER TABLE "site_setting"
  ADD COLUMN "transfer_window_minutes" INTEGER NOT NULL DEFAULT 15,
  ADD CONSTRAINT "site_setting_transfer_window_minutes_check"
    CHECK ("transfer_window_minutes" BETWEEN 5 AND 40);

-- 3. The attention columns ------------------------------------------------------
ALTER TABLE "payment"
  ADD COLUMN "attention_reason" "payment_attention_reason",
  ADD COLUMN "attention_at" TIMESTAMPTZ(6),
  -- What Monnify said it received, in kobo, when it said (never revenue).
  ADD COLUMN "attention_amount_paid_kobo" INTEGER,
  -- "Handled off-system": who and when, and a note (audited).
  ADD COLUMN "attention_resolved_at" TIMESTAMPTZ(6),
  ADD COLUMN "attention_resolved_by" UUID,
  ADD COLUMN "attention_note" TEXT;

ALTER TABLE "payment"
  ADD CONSTRAINT "payment_attention_resolved_by_fkey" FOREIGN KEY ("attention_resolved_by")
    REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "payment_attention_idx" ON "payment" ("site_id", "attention_at")
  WHERE "attention_reason" IS NOT NULL;

-- 4. Rules on methods and gateways (replacing 0007's) ---------------------------
-- Was (0007): (method = 'CARD') = (provider IS NOT NULL)
ALTER TABLE "payment" DROP CONSTRAINT "payment_provider_iff_card";
ALTER TABLE "payment"
  -- Every payment but cash has a gateway.
  ADD CONSTRAINT "payment_provider_iff_not_cash" CHECK (("method"::text <> 'CASH') = ("provider" IS NOT NULL)),
  -- ONLINE and TRANSFER exist only on Monnify; a Paystack payment is CARD.
  ADD CONSTRAINT "payment_method_provider_check" CHECK (
    ("method"::text NOT IN ('ONLINE', 'TRANSFER') OR "provider" = 'MONNIFY')
    AND ("provider" IS DISTINCT FROM 'PAYSTACK' OR "method"::text = 'CARD')
  ),
  -- ONLINE is never a confirmed payment; TRANSFER exists only once confirmed.
  ADD CONSTRAINT "payment_online_unconfirmed_check" CHECK ("method"::text <> 'ONLINE' OR "status"::text NOT IN ('SUCCESS', 'DUPLICATE')),
  ADD CONSTRAINT "payment_transfer_confirmed_check" CHECK ("method"::text <> 'TRANSFER' OR "status"::text IN ('SUCCESS', 'DUPLICATE'));

-- Was (0007): DUPLICATE needs method CARD and its own gateway's answer.
ALTER TABLE "payment" DROP CONSTRAINT "payment_duplicate_check";
ALTER TABLE "payment"
  ADD CONSTRAINT "payment_duplicate_check" CHECK (
    "status"::text <> 'DUPLICATE' OR (
      "method"::text IN ('CARD', 'TRANSFER') AND (
        ("provider" = 'PAYSTACK' AND "paystack_event" IS NOT NULL)
        OR ("provider" = 'MONNIFY' AND "gateway_event" IS NOT NULL)
      )
    )
  );

-- 5. Rules on attention ----------------------------------------------------------
ALTER TABLE "payment"
  ADD CONSTRAINT "payment_attention_check" CHECK (
    -- reason and time together; Monnify payments only
    ("attention_reason" IS NULL) = ("attention_at" IS NULL)
    AND ("attention_reason" IS NULL OR "provider" = 'MONNIFY')
    -- never on a confirmed payment: attention is never revenue
    AND ("attention_reason" IS NULL OR "status"::text NOT IN ('SUCCESS', 'DUPLICATE'))
    AND ("attention_amount_paid_kobo" IS NULL OR ("attention_reason" IS NOT NULL AND "attention_amount_paid_kobo" >= 0))
    -- handled: who and when together, only on a marked payment
    AND ("attention_resolved_at" IS NULL) = ("attention_resolved_by" IS NULL)
    AND ("attention_resolved_at" IS NULL OR "attention_reason" IS NOT NULL)
    AND ("attention_note" IS NULL OR "attention_resolved_at" IS NOT NULL)
  );

-- 6. The guard: as 0007, plus the method rule and the attention rules ------------
CREATE OR REPLACE FUNCTION "payment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  attention_changed boolean;
BEGIN
  IF NEW."ticket_id" IS DISTINCT FROM OLD."ticket_id" THEN RAISE EXCEPTION 'payment ticket_id cannot change'; END IF;
  IF NEW."amount_kobo" IS DISTINCT FROM OLD."amount_kobo" THEN RAISE EXCEPTION 'payment amount_kobo cannot change'; END IF;
  -- TRANSFER-1: the method changes only ONLINE -> CARD or TRANSFER, once, on a
  -- Monnify payment, in the same update that confirms it (SUCCESS or DUPLICATE).
  IF NEW."method" IS DISTINCT FROM OLD."method" THEN
    IF NOT (
      OLD."method"::text = 'ONLINE'
      AND NEW."method"::text IN ('CARD', 'TRANSFER')
      AND OLD."provider" = 'MONNIFY'
      AND OLD."status"::text NOT IN ('SUCCESS', 'DUPLICATE')
      AND NEW."status"::text IN ('SUCCESS', 'DUPLICATE')
    ) THEN
      RAISE EXCEPTION 'payment method cannot change (only ONLINE to CARD or TRANSFER, when Monnify confirms it)';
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

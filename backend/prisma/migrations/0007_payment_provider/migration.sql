-- PAY-2: Monnify as a second card gateway behind PAYMENT_PROVIDER.
--
-- Each CARD payment records the gateway it was started with, and is always
-- confirmed through THAT gateway, even if the setting changes while it is
-- open. Cash never touches a gateway: its provider stays NULL.
--
-- Order matters (PAY-2 condition A2): the columns, then the backfill of the
-- existing card rows, THEN the replaced guard and checks, so the backfill is
-- not refused by the new rules.

-- 1. The provider, and Monnify's own answer -------------------------------
CREATE TYPE "payment_provider" AS ENUM ('PAYSTACK', 'MONNIFY');

ALTER TABLE "payment"
  ADD COLUMN "provider" "payment_provider",
  -- Monnify's transactionReference: reconciliation only, never a credential,
  -- never in a QR.
  ADD COLUMN "gateway_reference" TEXT,
  -- Monnify's verified answer, allow-listed fields only (no card details).
  ADD COLUMN "gateway_event" JSONB;

-- 2. Backfill: every existing card payment was a Paystack one ---------------
UPDATE "payment" SET "provider" = 'PAYSTACK' WHERE "method" = 'CARD';

-- 3. Exactly the card payments have a provider -------------------------------
ALTER TABLE "payment"
  ADD CONSTRAINT "payment_provider_iff_card" CHECK (("method" = 'CARD') = ("provider" IS NOT NULL)),
  -- Each provider keeps only its own answer.
  ADD CONSTRAINT "payment_provider_answer_check" CHECK (
    "provider" IS DISTINCT FROM 'MONNIFY' OR ("paystack_event" IS NULL AND "paystack_paid_at" IS NULL)
  ),
  ADD CONSTRAINT "payment_provider_gateway_check" CHECK (
    "provider" IS DISTINCT FROM 'PAYSTACK' OR ("gateway_reference" IS NULL AND "gateway_event" IS NULL)
  );

-- 4. Cash: nothing from any gateway (condition A3) ---------------------------
ALTER TABLE "payment" DROP CONSTRAINT "payment_cash_check";
ALTER TABLE "payment"
  ADD CONSTRAINT "payment_cash_check" CHECK (
    "method" <> 'CASH' OR (
      "status" = 'SUCCESS' AND "authorization_url" IS NULL AND "access_code" IS NULL
      AND "paystack_event" IS NULL AND "paystack_paid_at" IS NULL
      AND "provider" IS NULL AND "gateway_reference" IS NULL AND "gateway_event" IS NULL
    )
  );

-- 5. DUPLICATE needs the stored answer of the payment's OWN gateway (A1) ------
-- Was (0003): status <> 'DUPLICATE' OR (method = 'CARD' AND paystack_event IS NOT NULL)
ALTER TABLE "payment" DROP CONSTRAINT "payment_duplicate_check";
ALTER TABLE "payment"
  ADD CONSTRAINT "payment_duplicate_check" CHECK (
    "status"::text <> 'DUPLICATE' OR (
      "method" = 'CARD' AND (
        ("provider" = 'PAYSTACK' AND "paystack_event" IS NOT NULL)
        OR ("provider" = 'MONNIFY' AND "gateway_event" IS NOT NULL)
      )
    )
  );

-- 6. The guard: as 0003, plus provider and gateway_reference (A2) -------------
-- provider never changes once set; gateway_reference may go from NULL to a
-- value once, and never changes after.
CREATE OR REPLACE FUNCTION "payment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."ticket_id" IS DISTINCT FROM OLD."ticket_id" THEN RAISE EXCEPTION 'payment ticket_id cannot change'; END IF;
  IF NEW."amount_kobo" IS DISTINCT FROM OLD."amount_kobo" THEN RAISE EXCEPTION 'payment amount_kobo cannot change'; END IF;
  IF NEW."method" IS DISTINCT FROM OLD."method" THEN RAISE EXCEPTION 'payment method cannot change'; END IF;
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
  RETURN NEW;
END;
$$;

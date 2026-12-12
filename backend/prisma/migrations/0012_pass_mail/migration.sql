-- PASS-2b: real mail (SendGrid), the pass receipt email, and SendGrid's signed events.
-- Forward-only and additive: new enum values, two nullable columns, an index, a foreign
-- key, a check and a guard trigger. Existing rows are not changed.
--
--   email_kind      + PASS_RECEIPT
--   email_status    + DELIVERED, BOUNCED, DROPPED, DEFERRED, NOT_SENT
--   audit_action    + PASS_RECEIPT_EMAIL_RESENT
--   email_message   + last_event_at (SendGrid's last event), + payment_id (the receipt's payment)
--
-- ALTER TYPE ... ADD VALUE inside the migration's transaction: a new value cannot be
-- USED before the transaction commits, so every rule below compares kinds and statuses
-- as text (as 0010 and 0011 do). Nothing in this file inserts a row with a new value.

-- 1. Enum values ---------------------------------------------------------------------
ALTER TYPE "email_kind" ADD VALUE 'PASS_RECEIPT';
ALTER TYPE "email_status" ADD VALUE 'DELIVERED';
ALTER TYPE "email_status" ADD VALUE 'BOUNCED';
ALTER TYPE "email_status" ADD VALUE 'DROPPED';
ALTER TYPE "email_status" ADD VALUE 'DEFERRED';
ALTER TYPE "email_status" ADD VALUE 'NOT_SENT';
ALTER TYPE "audit_action" ADD VALUE 'PASS_RECEIPT_EMAIL_RESENT';

-- 2. Columns ---------------------------------------------------------------------------
ALTER TABLE "email_message" ADD COLUMN "last_event_at" TIMESTAMPTZ(6);
ALTER TABLE "email_message" ADD COLUMN "payment_id" UUID;

-- CreateIndex
CREATE INDEX "email_message_payment_id_idx" ON "email_message"("payment_id");

-- AddForeignKey
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. Rules Prisma cannot express -------------------------------------------------------
-- A receipt names its payment; nothing else does.
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_receipt_kind_check"
  CHECK (("kind"::text = 'PASS_RECEIPT') = ("payment_id" IS NOT NULL));

-- A receipt is for a SUCCESS payment of a period of its own pass, on its own site.
-- After insert: site, pass, kind, link and payment never change; attempts never go down.
CREATE FUNCTION "email_message_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."payment_id" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "payment" p JOIN "pass_period" pp ON pp."id" = p."pass_period_id"
       WHERE p."id" = NEW."payment_id" AND p."status"::text = 'SUCCESS'
         AND pp."pass_id" = NEW."pass_id" AND p."site_id" = NEW."site_id"
    ) THEN
      RAISE EXCEPTION 'a receipt email is only for a SUCCESS payment of its own pass' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."site_id" IS DISTINCT FROM OLD."site_id" OR NEW."pass_id" IS DISTINCT FROM OLD."pass_id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind" OR NEW."pass_pay_link_id" IS DISTINCT FROM OLD."pass_pay_link_id"
     OR NEW."payment_id" IS DISTINCT FROM OLD."payment_id" THEN
    RAISE EXCEPTION 'an email row keeps its site, pass, kind, link and payment' USING ERRCODE = '23514';
  END IF;
  IF NEW."attempts" < OLD."attempts" THEN
    RAISE EXCEPTION 'an email row''s attempts never go down' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "email_message_guard" BEFORE INSERT OR UPDATE ON "email_message"
  FOR EACH ROW EXECUTE FUNCTION "email_message_guard"();

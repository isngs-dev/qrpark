-- PASS-4: the renewal reminder email, 7 days before a pass ends (docs/pass-flow.md,
-- "Renewing" step 1). docs/schema.md describes every rule below.
-- Forward-only and additive: one enum value, one nullable column (NULL on every existing
-- row), two unique keys, one key, one check that every existing row meets, one function,
-- and the email guard widened for the new kind only. Existing rows are not changed.
--
--   email_kind      + PASS_REMINDER
--   email_message   + pass_period_id: the period a reminder is for. Set if and only if the
--                     kind is PASS_REMINDER; UNIQUE: ONE reminder per period, ever (a double
--                     run, a restart or two api instances insert one row; the others get
--                     nothing). (pass_period_id, pass_id) -> pass_period (id, pass_id): the
--                     period is of the row's own pass.
--   email_message_guard: a reminder is made only for a PAID or IMPORTED period of a pass not
--                     cancelled; its period never changes; once it has left SENDING it never
--                     goes back (no second send through the same row).
--   pass_reminder_due(end_date, at): the window, on the database's Lagos date.
--
-- ALTER TYPE ... ADD VALUE inside the migration's transaction: a new value cannot be USED
-- before the transaction commits, so every rule below compares as text (as 0010-0013 do).

-- 1. Prisma's own diff (unchanged) ------------------------------------------------------
-- AlterEnum
ALTER TYPE "email_kind" ADD VALUE 'PASS_REMINDER';

-- AlterTable
ALTER TABLE "email_message" ADD COLUMN     "pass_period_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "email_message_pass_period_id_key" ON "email_message"("pass_period_id");

-- CreateIndex
CREATE UNIQUE INDEX "pass_period_id_pass_id_key" ON "pass_period"("id", "pass_id");

-- AddForeignKey
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_pass_period_id_pass_id_fkey" FOREIGN KEY ("pass_period_id", "pass_id") REFERENCES "pass_period"("id", "pass_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. Rules Prisma cannot express ---------------------------------------------------------
-- A reminder row, and only a reminder row, names its period.
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_reminder_kind_check"
  CHECK (("kind"::text = 'PASS_REMINDER') = ("pass_period_id" IS NOT NULL));

-- The reminder window: from 7 days before the end date to the end date itself, on the Lagos
-- date of [at] (the database clock when called with now()). Never after the pass has ended.
CREATE FUNCTION "pass_reminder_due"(end_date date, at timestamptz) RETURNS boolean
LANGUAGE sql STABLE STRICT AS $$
  SELECT lagos_date(at) BETWEEN end_date - 7 AND end_date
$$;

-- 0012's guard, with PASS-4's rules added (marked).
CREATE OR REPLACE FUNCTION "email_message_guard"() RETURNS trigger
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
    -- PASS-4: a reminder is for a PAID or IMPORTED period (it has an end date) of a pass
    -- not cancelled, on the row's site.
    IF NEW."pass_period_id" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "pass_period" pp JOIN "pass" ps ON ps."id" = pp."pass_id"
       WHERE pp."id" = NEW."pass_period_id" AND pp."pass_id" = NEW."pass_id" AND pp."site_id" = NEW."site_id"
         AND pp."status"::text IN ('PAID', 'IMPORTED') AND pp."end_date" IS NOT NULL AND ps."cancelled_at" IS NULL
    ) THEN
      RAISE EXCEPTION 'a reminder is only for a paid or imported period of a pass not cancelled' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."site_id" IS DISTINCT FROM OLD."site_id" OR NEW."pass_id" IS DISTINCT FROM OLD."pass_id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind" OR NEW."pass_pay_link_id" IS DISTINCT FROM OLD."pass_pay_link_id"
     OR NEW."payment_id" IS DISTINCT FROM OLD."payment_id"
     OR NEW."pass_period_id" IS DISTINCT FROM OLD."pass_period_id" THEN -- PASS-4: and the period
    RAISE EXCEPTION 'an email row keeps its site, pass, kind, link, payment and period' USING ERRCODE = '23514';
  END IF;
  IF NEW."attempts" < OLD."attempts" THEN
    RAISE EXCEPTION 'an email row''s attempts never go down' USING ERRCODE = '23514';
  END IF;
  -- PASS-4: a reminder that has left SENDING never goes back: no second send through it.
  IF OLD."kind"::text = 'PASS_REMINDER' AND OLD."status"::text <> 'SENDING' AND NEW."status"::text = 'SENDING' THEN
    RAISE EXCEPTION 'a reminder email is sent at most once: it never returns to SENDING' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

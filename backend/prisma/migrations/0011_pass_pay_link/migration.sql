-- PASS-2a: the pass payment link (docs/pass-flow.md "Payment"; .evidence/PASS-2-plan.md).
-- docs/schema.md describes every rule below.
--
-- Written by hand around Prisma's own diff (section 2 is that diff,
-- unchanged): the rules are triggers, partial indexes and checks that Prisma
-- cannot express. Forward-only and additive: the code of cd2b41c runs on it.
--
-- What it adds:
--   pass_pay_link   a payment link for one pass period; the token stored only as its SHA-256
--   email_message   what the mail service was asked to send, and its answer (no address, subject or body)
--   payment         pass_pay_link_id: the link a pass payment was opened from
--   pass_period     the amount and duration are also frozen while a live link exists
--   gate            (id, site_id) unique; pass_visit's gates are of the visit's own site (item 13c)

-- 1. One-time check (item 13c): every existing visit's gates are of its own site.
--    If not, the migration stops here and changes nothing.
DO $$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad
    FROM "pass_visit" v
    LEFT JOIN "gate" ge ON ge."id" = v."entry_gate_id"
    LEFT JOIN "gate" gx ON gx."id" = v."exit_gate_id"
   WHERE (v."entry_gate_id" IS NOT NULL AND ge."site_id" IS DISTINCT FROM v."site_id")
      OR (v."exit_gate_id" IS NOT NULL AND gx."site_id" IS DISTINCT FROM v."site_id");
  IF bad > 0 THEN
    RAISE EXCEPTION '0011: % pass_visit row(s) have a gate of another site; nothing changed', bad;
  END IF;
  RAISE NOTICE '0011 check: % pass_visit rows, all gates of their own site', (SELECT count(*) FROM "pass_visit");
END;
$$;

-- 2. Prisma: enums, tables, indexes, keys -------------------------------------
CREATE TYPE "pass_pay_link_revoke_reason" AS ENUM ('ADMIN', 'REPLACED', 'EMAIL_FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "email_kind" AS ENUM ('PASS_LINK');

-- CreateEnum
CREATE TYPE "email_status" AS ENUM ('SENDING', 'ACCEPTED', 'FAILED');



ALTER TYPE "audit_action" ADD VALUE 'PASS_LINK_SENT';
ALTER TYPE "audit_action" ADD VALUE 'PASS_LINK_REVOKED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_ONLINE_PAID';

-- DropForeignKey
ALTER TABLE "pass_visit" DROP CONSTRAINT "pass_visit_entry_gate_id_fkey";

-- DropForeignKey
ALTER TABLE "pass_visit" DROP CONSTRAINT "pass_visit_exit_gate_id_fkey";

-- AlterTable
ALTER TABLE "payment" ADD COLUMN     "pass_pay_link_id" UUID;

-- CreateTable
CREATE TABLE "pass_pay_link" (
    "id" UUID NOT NULL,
    "site_id" UUID NOT NULL,
    "pass_period_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + '24:00:00'::interval),
    "first_opened_at" TIMESTAMPTZ(6),
    "open_count" INTEGER NOT NULL DEFAULT 0,
    "used_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "revoked_by" UUID,
    "revoked_reason" "pass_pay_link_revoke_reason",

    CONSTRAINT "pass_pay_link_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_message" (
    "id" UUID NOT NULL,
    "site_id" UUID NOT NULL,
    "pass_id" UUID NOT NULL,
    "pass_pay_link_id" UUID,
    "kind" "email_kind" NOT NULL,
    "status" "email_status" NOT NULL DEFAULT 'SENDING',
    "provider_message_id" TEXT,
    "error_category" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "email_message_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pass_pay_link_token_hash_key" ON "pass_pay_link"("token_hash");

-- CreateIndex
CREATE INDEX "pass_pay_link_pass_period_id_idx" ON "pass_pay_link"("pass_period_id");

-- CreateIndex
CREATE UNIQUE INDEX "pass_pay_link_id_pass_period_id_key" ON "pass_pay_link"("id", "pass_period_id");

-- CreateIndex
CREATE INDEX "email_message_pass_id_created_at_idx" ON "email_message"("pass_id", "created_at");

-- CreateIndex
CREATE INDEX "email_message_pass_pay_link_id_idx" ON "email_message"("pass_pay_link_id");

-- CreateIndex
CREATE UNIQUE INDEX "gate_id_site_id_key" ON "gate"("id", "site_id");

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_pass_pay_link_id_pass_period_id_fkey" FOREIGN KEY ("pass_pay_link_id", "pass_period_id") REFERENCES "pass_pay_link"("id", "pass_period_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "pass_visit" ADD CONSTRAINT "pass_visit_entry_gate_id_site_id_fkey" FOREIGN KEY ("entry_gate_id", "site_id") REFERENCES "gate"("id", "site_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "pass_visit" ADD CONSTRAINT "pass_visit_exit_gate_id_site_id_fkey" FOREIGN KEY ("exit_gate_id", "site_id") REFERENCES "gate"("id", "site_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "pass_pay_link" ADD CONSTRAINT "pass_pay_link_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pass_pay_link" ADD CONSTRAINT "pass_pay_link_pass_period_id_fkey" FOREIGN KEY ("pass_period_id") REFERENCES "pass_period"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pass_pay_link" ADD CONSTRAINT "pass_pay_link_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pass_pay_link" ADD CONSTRAINT "pass_pay_link_revoked_by_fkey" FOREIGN KEY ("revoked_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_pass_id_site_id_fkey" FOREIGN KEY ("pass_id", "site_id") REFERENCES "pass"("id", "site_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_pass_pay_link_id_fkey" FOREIGN KEY ("pass_pay_link_id") REFERENCES "pass_pay_link"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- 5. Rules Prisma cannot express ---------------------------------------------------

-- A link lives 24 hours from its creation, both set by the database (the trigger below).
ALTER TABLE "pass_pay_link"
  ADD CONSTRAINT "pass_pay_link_expiry_check" CHECK ("expires_at" = "created_at" + interval '24 hours'),
  ADD CONSTRAINT "pass_pay_link_token_hash_check" CHECK ("token_hash" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "pass_pay_link_revoked_check" CHECK (
    ("revoked_at" IS NULL) = ("revoked_reason" IS NULL)
    AND ("revoked_by" IS NULL OR "revoked_at" IS NOT NULL)
    AND ("revoked_reason" IS NULL OR "revoked_reason"::text NOT IN ('ADMIN', 'REPLACED') OR "revoked_by" IS NOT NULL)
  ),
  ADD CONSTRAINT "pass_pay_link_used_or_revoked_check" CHECK ("used_at" IS NULL OR "revoked_at" IS NULL),
  ADD CONSTRAINT "pass_pay_link_open_count_check" CHECK ("open_count" >= 0 AND ("open_count" = 0) = ("first_opened_at" IS NULL));

-- At most one LIVE link per period (not revoked, not used; an expired one included).
CREATE UNIQUE INDEX "pass_pay_link_one_live_per_period" ON "pass_pay_link" ("pass_period_id")
  WHERE "revoked_at" IS NULL AND "used_at" IS NULL;

-- A link: made by an ADMIN, for an UNPAID period of a pass not cancelled, of
-- the link's own site; created_at and expires_at are the database's. After
-- that only: the open hint (open_count up, first_opened_at once), used_at
-- once, the revocation once. A used or revoked link changes no more. Never
-- deleted.
CREATE FUNCTION "pass_pay_link_guard"() RETURNS trigger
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
     OR NEW."expires_at" IS DISTINCT FROM OLD."expires_at" THEN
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
CREATE TRIGGER "pass_pay_link_guard" BEFORE INSERT OR UPDATE OR DELETE ON "pass_pay_link"
  FOR EACH ROW EXECUTE FUNCTION "pass_pay_link_guard"();

-- A pass payment that is not cash comes from a link (of its own period, by
-- the composite key); a cash payment or a ticket payment has none.
ALTER TABLE "payment" ADD CONSTRAINT "payment_pass_link_check" CHECK (
  ("pass_period_id" IS NULL AND "pass_pay_link_id" IS NULL)
  OR ("pass_period_id" IS NOT NULL AND ("method"::text = 'CASH') = ("pass_pay_link_id" IS NULL))
);

-- PASS-2: a pass payment's link never changes, and an online pass payment
-- becomes SUCCESS or DUPLICATE only with Monnify's verified answer stored
-- (gateway_event, written by SettlementService from the verify answer).
CREATE FUNCTION "payment_pass_online_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."pass_pay_link_id" IS DISTINCT FROM OLD."pass_pay_link_id" THEN
    RAISE EXCEPTION 'payment pass_pay_link_id cannot change';
  END IF;
  IF NEW."pass_period_id" IS NOT NULL AND NEW."method"::text <> 'CASH'
     AND NEW."status"::text IN ('SUCCESS', 'DUPLICATE') AND OLD."status"::text NOT IN ('SUCCESS', 'DUPLICATE')
     AND (NEW."provider" IS DISTINCT FROM 'MONNIFY' OR NEW."gateway_event" IS NULL) THEN
    RAISE EXCEPTION 'pass payment % refused: an online pass payment is confirmed only with Monnify''s verify answer', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "payment_pass_online_guard" BEFORE UPDATE ON "payment" FOR EACH ROW EXECUTE FUNCTION "payment_pass_online_guard"();

-- email_message: the counters only grow; kind, pass, link and site never change.
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_attempts_check" CHECK ("attempts" >= 0);
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_link_kind_check" CHECK (("kind"::text = 'PASS_LINK') = ("pass_pay_link_id" IS NOT NULL));

-- 6. The freeze (Q2, decided 2026-12-11): the amount and duration of a pass
--    period are frozen while (a) a link is live for it (not revoked; an
--    expired link still freezes until it is revoked or used), or (b) ANY
--    payment row exists for it, any status, or (c) it is not UNPAID (cash or
--    online confirmed, or imported). A revoked link alone does not freeze.
--    Everything else is 0009's pass_period_guard, unchanged.
CREATE OR REPLACE FUNCTION "pass_period_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cancelled timestamptz;
  paying record;
  latest_end date;
BEGIN
  IF NEW."pass_id" IS DISTINCT FROM OLD."pass_id" OR NEW."site_id" IS DISTINCT FROM OLD."site_id" OR NEW."seq" IS DISTINCT FROM OLD."seq"
     OR NEW."created_by" IS DISTINCT FROM OLD."created_by" OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."import_batch_id" IS DISTINCT FROM OLD."import_batch_id" THEN
    RAISE EXCEPTION 'pass period identity cannot change';
  END IF;
  IF NEW."amount_kobo" IS DISTINCT FROM OLD."amount_kobo" OR NEW."months" IS DISTINCT FROM OLD."months" THEN
    IF OLD."status"::text <> 'UNPAID' OR EXISTS (SELECT 1 FROM "payment" WHERE "pass_period_id" = OLD."id") THEN
      RAISE EXCEPTION 'pass period amount and duration are frozen once a payment exists' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "pass_pay_link" WHERE "pass_period_id" = OLD."id" AND "revoked_at" IS NULL) THEN
      RAISE EXCEPTION 'pass period amount and duration are frozen while a payment link is live: revoke it first' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD."status"::text <> 'UNPAID' THEN
    IF NEW."status" IS DISTINCT FROM OLD."status" OR NEW."paid_payment_id" IS DISTINCT FROM OLD."paid_payment_id"
       OR NEW."start_date" IS DISTINCT FROM OLD."start_date" OR NEW."end_date" IS DISTINCT FROM OLD."end_date" THEN
      RAISE EXCEPTION 'a paid or imported pass period never changes';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status"::text = 'IMPORTED' THEN
    RAISE EXCEPTION 'pass period: UNPAID cannot become IMPORTED' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status"::text = 'UNPAID' THEN
    IF NEW."start_date" IS NOT NULL OR NEW."end_date" IS NOT NULL THEN
      RAISE EXCEPTION 'pass period: an unpaid period has no dates' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UNPAID -> PAID.
  SELECT "cancelled_at" INTO cancelled FROM "pass" WHERE "id" = NEW."pass_id" FOR UPDATE;
  IF cancelled IS NOT NULL THEN
    RAISE EXCEPTION 'pass period PAID refused: the pass is cancelled' USING ERRCODE = 'check_violation';
  END IF;
  SELECT "status"::text AS status, "pass_period_id" INTO paying FROM "payment" WHERE "id" = NEW."paid_payment_id" FOR SHARE;
  IF paying.status IS DISTINCT FROM 'SUCCESS' OR paying.pass_period_id IS DISTINCT FROM NEW."id" THEN
    RAISE EXCEPTION 'pass period PAID refused: payment % is not a SUCCESS payment of this period', NEW."paid_payment_id"
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT max("end_date") INTO latest_end FROM "pass_period" WHERE "pass_id" = NEW."pass_id" AND "id" <> NEW."id";
  NEW."start_date" := GREATEST(lagos_today(), COALESCE(latest_end + 1, lagos_today()));
  NEW."end_date" := pass_period_end(NEW."start_date", NEW."months");
  RETURN NEW;
END;
$$;

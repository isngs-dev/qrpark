-- PASS-1: passes, created and paid for (cash, by an ADMIN) in the Admin Portal.
-- docs/pass-flow.md is the design; docs/schema.md describes every rule below.
--
-- Written by hand (as 0003 and 0008): the rules here are triggers, partial
-- indexes and checks that Prisma cannot express. The Prisma schema mirrors the
-- tables and columns only.
--
-- What it adds:
--   customer_category   shop owner / taxi driver / regular user (configurable)
--   stored_file         a receipt image's metadata; the bytes are on a private volume
--   pass                one per plate while not cancelled (expired included)
--   pass_period         a paid or to-be-paid period; dates set by the DATABASE
--   pass_token          the sticker's QR, and its history
--   payment             a payment is for a ticket OR a pass period
--   site_setting        pass_min_amount_kobo (NULL = off)

-- 1. Enum values ------------------------------------------------------------------
ALTER TYPE "audit_action" ADD VALUE 'CUSTOMER_CATEGORY_CREATED';
ALTER TYPE "audit_action" ADD VALUE 'CUSTOMER_CATEGORY_UPDATED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_RECEIPT_UPLOADED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_RECEIPT_VIEWED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_CREATED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_AMOUNT_SET';
ALTER TYPE "audit_action" ADD VALUE 'PASS_RENEWAL_OPENED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_CASH_CONFIRMED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_STICKER_PRINTED';
ALTER TYPE "audit_action" ADD VALUE 'PASS_CANCELLED';
-- A Monnify payment confirmed for a pass that was cancelled meanwhile: kept on
-- the attention list, never PAID, never lost.
ALTER TYPE "payment_attention_reason" ADD VALUE 'PASS_CANCELLED';

CREATE TYPE "pass_period_status" AS ENUM ('UNPAID', 'PAID', 'IMPORTED');
-- REPLACED is reserved for a later "replace QR"; nothing may use it yet.
CREATE TYPE "pass_token_reason" AS ENUM ('FIRST_PAYMENT', 'IMPORT', 'REPLACED');
CREATE TYPE "stored_file_kind" AS ENUM ('PASS_RECEIPT');

-- 2. Helpers ----------------------------------------------------------------------
-- The Lagos calendar date of an instant, and today's, on the database clock.
CREATE FUNCTION "lagos_date"(ts timestamptz) RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT (ts AT TIME ZONE 'Africa/Lagos')::date
$$;
CREATE FUNCTION "lagos_today"() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT lagos_date(now())
$$;

-- The last day of a period of m calendar months starting on s: the day before
-- the same day-of-month m months later; when that day does not exist, the last
-- day of that month (31 Jan + 1 month ends 28/29 Feb; 14 Jan + 1 ends 13 Feb).
CREATE FUNCTION "pass_period_end"(s date, m integer) RETURNS date
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE
    WHEN extract(day FROM (s + make_interval(months => m))::date) < extract(day FROM s)
      THEN (s + make_interval(months => m))::date
    ELSE (s + make_interval(months => m))::date - 1
  END
$$;

-- 3. customer_category -----------------------------------------------------------
CREATE TABLE "customer_category" (
  "id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "allowed_months" INTEGER[] NOT NULL,
  "receipt_required" BOOLEAN NOT NULL DEFAULT false,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "customer_category_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "customer_category_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "customer_category_code_check" CHECK ("code" ~ '^[A-Z][A-Z0-9_]{0,31}$'),
  CONSTRAINT "customer_category_name_check" CHECK ("name" = btrim("name") AND char_length("name") BETWEEN 1 AND 60),
  -- 1 to 12 choices, each 1 to 24 months, no NULL.
  CONSTRAINT "customer_category_allowed_months_check" CHECK (
    cardinality("allowed_months") BETWEEN 1 AND 12
    AND array_position("allowed_months", NULL) IS NULL
    AND 1 <= ALL ("allowed_months") AND 24 >= ALL ("allowed_months")
  )
);
CREATE UNIQUE INDEX "customer_category_site_id_code_key" ON "customer_category" ("site_id", "code");

-- 4. stored_file (receipt images) -------------------------------------------------
-- The bytes live on a private volume (RECEIPTS_DIR), named by this row's id;
-- never under a public path. JPEG and PNG only (checked by leading bytes in
-- the app), 5 MB at most, original kept. A row never changes.
CREATE TABLE "stored_file" (
  "id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "kind" "stored_file_kind" NOT NULL,
  "content_type" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "sha256" TEXT NOT NULL,
  "uploaded_by" UUID NOT NULL,
  "uploaded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "stored_file_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stored_file_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "stored_file_uploaded_by_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "stored_file_content_type_check" CHECK ("content_type" IN ('image/jpeg', 'image/png')),
  CONSTRAINT "stored_file_size_check" CHECK ("size_bytes" BETWEEN 1 AND 5242880),
  CONSTRAINT "stored_file_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$')
);

CREATE FUNCTION "stored_file_frozen"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'stored_file rows never change or go';
END;
$$;
CREATE TRIGGER "stored_file_frozen" BEFORE UPDATE OR DELETE ON "stored_file"
  FOR EACH ROW EXECUTE FUNCTION "stored_file_frozen"();

-- 5. pass ---------------------------------------------------------------------------
CREATE TABLE "pass" (
  "id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "holder_name" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "plate" TEXT NOT NULL,
  "plate_norm" TEXT NOT NULL,
  "vehicle_category_id" UUID NOT NULL,
  "customer_category_id" UUID NOT NULL,
  "receipt_file_id" UUID,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  "cancelled_at" TIMESTAMPTZ(6),
  "cancelled_by" UUID,
  "cancel_reason" TEXT,
  CONSTRAINT "pass_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pass_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_vehicle_category_id_fkey" FOREIGN KEY ("vehicle_category_id") REFERENCES "vehicle_category"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_customer_category_id_fkey" FOREIGN KEY ("customer_category_id") REFERENCES "customer_category"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_receipt_file_id_fkey" FOREIGN KEY ("receipt_file_id") REFERENCES "stored_file"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_cancelled_by_fkey" FOREIGN KEY ("cancelled_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_holder_name_check" CHECK ("holder_name" = btrim("holder_name") AND char_length("holder_name") BETWEEN 1 AND 100),
  CONSTRAINT "pass_phone_check" CHECK ("phone" ~ '^\+?[0-9]{7,15}$'),
  CONSTRAINT "pass_email_check" CHECK (char_length("email") <= 254 AND "email" ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  CONSTRAINT "pass_plate_check" CHECK ("plate" = btrim("plate") AND char_length("plate") BETWEEN 1 AND 20),
  -- The plate compared without spaces, dashes or case: "abc-123" is "ABC123".
  CONSTRAINT "pass_plate_norm_check" CHECK (
    "plate_norm" = upper(regexp_replace("plate", '[^A-Za-z0-9]', '', 'g')) AND "plate_norm" ~ '^[A-Z0-9]{2,15}$'
  ),
  CONSTRAINT "pass_cancelled_fields_check" CHECK (
    ("cancelled_at" IS NULL) = ("cancelled_by" IS NULL) AND ("cancelled_at" IS NULL) = ("cancel_reason" IS NULL)
    AND ("cancel_reason" IS NULL OR (char_length(btrim("cancel_reason")) BETWEEN 1 AND 200))
  )
);
-- ONE PASS PER PLATE: any pass not cancelled holds its plate, expired included
-- (an expired pass is renewed, never created again).
CREATE UNIQUE INDEX "pass_one_per_plate" ON "pass" ("site_id", "plate_norm") WHERE "cancelled_at" IS NULL;
-- One receipt, one pass.
CREATE UNIQUE INDEX "pass_receipt_file_id_key" ON "pass" ("receipt_file_id");
CREATE INDEX "pass_site_id_created_at_idx" ON "pass" ("site_id", "created_at");
-- The target of the periods' and tokens' (pass_id, site_id) keys: a period or a
-- token is always of its pass's site.
CREATE UNIQUE INDEX "pass_id_site_id_key" ON "pass" ("id", "site_id");

-- A new pass: not cancelled; the receipt its category requires, of the right kind.
CREATE FUNCTION "pass_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  needs_receipt boolean;
  file_kind text;
BEGIN
  IF NEW."cancelled_at" IS NOT NULL THEN
    RAISE EXCEPTION 'pass insert refused: a new pass is not cancelled' USING ERRCODE = 'check_violation';
  END IF;
  SELECT "receipt_required" INTO needs_receipt FROM "customer_category" WHERE "id" = NEW."customer_category_id";
  IF needs_receipt AND NEW."receipt_file_id" IS NULL THEN
    RAISE EXCEPTION 'pass insert refused: this customer category requires a receipt image' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."receipt_file_id" IS NOT NULL THEN
    SELECT "kind"::text INTO file_kind FROM "stored_file" WHERE "id" = NEW."receipt_file_id";
    IF file_kind IS DISTINCT FROM 'PASS_RECEIPT' THEN
      RAISE EXCEPTION 'pass insert refused: the receipt file is not a pass receipt' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "pass_insert_guard" BEFORE INSERT ON "pass" FOR EACH ROW EXECUTE FUNCTION "pass_insert_guard"();

-- After insert: the holder's details and categories do not change in PASS-1;
-- the only change is a cancel, once, and only for a pass that has never been
-- paid: no PAID or IMPORTED period, and no SUCCESS or PENDING payment on any
-- of its periods (ABANDONED and FAILED are fine).
CREATE FUNCTION "pass_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."site_id" IS DISTINCT FROM OLD."site_id"
     OR NEW."holder_name" IS DISTINCT FROM OLD."holder_name"
     OR NEW."phone" IS DISTINCT FROM OLD."phone"
     OR NEW."email" IS DISTINCT FROM OLD."email"
     OR NEW."plate" IS DISTINCT FROM OLD."plate"
     OR NEW."plate_norm" IS DISTINCT FROM OLD."plate_norm"
     OR NEW."vehicle_category_id" IS DISTINCT FROM OLD."vehicle_category_id"
     OR NEW."customer_category_id" IS DISTINCT FROM OLD."customer_category_id"
     OR NEW."receipt_file_id" IS DISTINCT FROM OLD."receipt_file_id"
     OR NEW."created_by" IS DISTINCT FROM OLD."created_by"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'pass details cannot change';
  END IF;
  IF OLD."cancelled_at" IS NOT NULL AND (NEW."cancelled_at" IS DISTINCT FROM OLD."cancelled_at"
      OR NEW."cancelled_by" IS DISTINCT FROM OLD."cancelled_by" OR NEW."cancel_reason" IS DISTINCT FROM OLD."cancel_reason") THEN
    RAISE EXCEPTION 'a cancelled pass stays cancelled';
  END IF;
  IF OLD."cancelled_at" IS NULL AND NEW."cancelled_at" IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM "pass_period" WHERE "pass_id" = OLD."id" AND "status"::text <> 'UNPAID') THEN
      RAISE EXCEPTION 'pass cancel refused: the pass has a paid or imported period' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
      SELECT 1 FROM "payment" p JOIN "pass_period" pp ON pp."id" = p."pass_period_id"
       WHERE pp."pass_id" = OLD."id" AND p."status"::text IN ('SUCCESS', 'PENDING')
    ) THEN
      RAISE EXCEPTION 'pass cancel refused: the pass has a successful or pending payment' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "pass_guard" BEFORE UPDATE ON "pass" FOR EACH ROW EXECUTE FUNCTION "pass_guard"();

-- 6. pass_period ------------------------------------------------------------------
CREATE TABLE "pass_period" (
  "id" UUID NOT NULL,
  "pass_id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "seq" INTEGER NOT NULL,
  "months" INTEGER NOT NULL,
  "amount_kobo" INTEGER NOT NULL,
  "status" "pass_period_status" NOT NULL DEFAULT 'UNPAID',
  "paid_payment_id" UUID,
  "start_date" DATE,
  "end_date" DATE,
  "import_batch_id" UUID,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "pass_period_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pass_period_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_period_pass_id_site_id_fkey" FOREIGN KEY ("pass_id", "site_id") REFERENCES "pass"("id", "site_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_period_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_period_seq_check" CHECK ("seq" >= 1),
  CONSTRAINT "pass_period_months_check" CHECK ("months" BETWEEN 1 AND 24),
  -- A positive whole number of kobo (an integer column: never a fraction).
  CONSTRAINT "pass_period_amount_kobo_check" CHECK ("amount_kobo" > 0),
  CONSTRAINT "pass_period_dates_check" CHECK (
    ("status"::text = 'UNPAID') = ("start_date" IS NULL)
    AND ("start_date" IS NULL) = ("end_date" IS NULL)
    AND ("start_date" IS NULL OR "start_date" <= "end_date")
  ),
  CONSTRAINT "pass_period_paid_iff_payment_check" CHECK (("status"::text = 'PAID') = ("paid_payment_id" IS NOT NULL)),
  CONSTRAINT "pass_period_imported_iff_batch_check" CHECK (("status"::text = 'IMPORTED') = ("import_batch_id" IS NOT NULL)),
  CONSTRAINT "pass_period_paid_end_check" CHECK ("status"::text <> 'PAID' OR "end_date" = pass_period_end("start_date", "months"))
);
CREATE UNIQUE INDEX "pass_period_pass_id_seq_key" ON "pass_period" ("pass_id", "seq");
-- The target of the payment's amount key: a payment's amount is its period's amount.
CREATE UNIQUE INDEX "pass_period_id_amount_kobo_key" ON "pass_period" ("id", "amount_kobo");
CREATE UNIQUE INDEX "pass_period_paid_payment_id_key" ON "pass_period" ("paid_payment_id");
-- At most one period waiting for payment per pass.
CREATE UNIQUE INDEX "pass_period_one_unpaid" ON "pass_period" ("pass_id") WHERE "status" = 'UNPAID';

-- A new period: UNPAID (IMPORTED is the import's, PASS-IMPORT); the next seq; a
-- duration its category allows; never on a cancelled pass. The pass row is
-- locked first, so periods of one pass are written one at a time.
CREATE FUNCTION "pass_period_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  p record;
  next_seq integer;
BEGIN
  SELECT pa."cancelled_at", cc."allowed_months" INTO p
    FROM "pass" pa JOIN "customer_category" cc ON cc."id" = pa."customer_category_id"
   WHERE pa."id" = NEW."pass_id" FOR UPDATE OF pa;
  IF p."cancelled_at" IS NOT NULL THEN
    RAISE EXCEPTION 'pass period refused: the pass is cancelled' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status"::text = 'PAID' THEN
    RAISE EXCEPTION 'pass period refused: a period starts UNPAID and becomes PAID through its payment' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status"::text = 'UNPAID' AND NOT (NEW."months" = ANY (p."allowed_months")) THEN
    RAISE EXCEPTION 'pass period refused: % months is not a duration this customer category allows', NEW."months"
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT COALESCE(max("seq"), 0) + 1 INTO next_seq FROM "pass_period" WHERE "pass_id" = NEW."pass_id";
  IF NEW."seq" <> next_seq THEN
    RAISE EXCEPTION 'pass period refused: seq must be %', next_seq USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."start_date" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "pass_period" WHERE "pass_id" = NEW."pass_id" AND "start_date" IS NOT NULL
       AND daterange("start_date", "end_date", '[]') && daterange(NEW."start_date", NEW."end_date", '[]')
  ) THEN
    RAISE EXCEPTION 'pass period refused: it overlaps another period of this pass' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "pass_period_insert_guard" BEFORE INSERT ON "pass_period" FOR EACH ROW EXECUTE FUNCTION "pass_period_insert_guard"();

-- After insert. The amount and duration are FROZEN once any payment exists for
-- the period (the payment's amount key is ON UPDATE RESTRICT as well). The
-- only status change is UNPAID -> PAID, through a SUCCESS payment of this
-- period, never on a cancelled pass. THE DATES ARE SET HERE, by the database,
-- whatever the update says: start = the later of today (Lagos) and the day
-- after the latest end date of the pass's other periods; end = pass_period_end.
CREATE FUNCTION "pass_period_guard"() RETURNS trigger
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
CREATE TRIGGER "pass_period_guard" BEFORE UPDATE ON "pass_period" FOR EACH ROW EXECUTE FUNCTION "pass_period_guard"();

-- 7. pass_token (the sticker's QR, and its history) ---------------------------------
-- Stored as tickets' tokens are (32 random bytes, base64url, 43 characters), so a
-- reprint prints the SAME QR. At most one live token per pass. A token exists
-- only for a pass with a PAID or IMPORTED period: NO QR UNTIL PAID.
CREATE TABLE "pass_token" (
  "id" UUID NOT NULL,
  "pass_id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "token" TEXT NOT NULL,
  "reason" "pass_token_reason" NOT NULL,
  "issued_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "first_printed_at" TIMESTAMPTZ(6),
  "print_count" INTEGER NOT NULL DEFAULT 0,
  "revoked_at" TIMESTAMPTZ(6),
  "revoked_by" UUID,
  "revoke_reason" TEXT,
  CONSTRAINT "pass_token_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pass_token_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_token_pass_id_site_id_fkey" FOREIGN KEY ("pass_id", "site_id") REFERENCES "pass"("id", "site_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_token_revoked_by_fkey" FOREIGN KEY ("revoked_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_token_token_check" CHECK ("token" ~ '^[A-Za-z0-9_-]{43}$'),
  CONSTRAINT "pass_token_print_check" CHECK ("print_count" >= 0 AND ("print_count" = 0) = ("first_printed_at" IS NULL)),
  CONSTRAINT "pass_token_revoked_fields_check" CHECK (
    ("revoked_at" IS NULL) = ("revoked_by" IS NULL) AND ("revoked_at" IS NULL) = ("revoke_reason" IS NULL)
  )
);
CREATE UNIQUE INDEX "pass_token_token_key" ON "pass_token" ("token");
CREATE UNIQUE INDEX "pass_token_one_live" ON "pass_token" ("pass_id") WHERE "revoked_at" IS NULL;

CREATE FUNCTION "pass_token_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."reason"::text = 'REPLACED' THEN
    RAISE EXCEPTION 'pass token refused: replacing a QR is not offered' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."revoked_at" IS NOT NULL OR NEW."print_count" <> 0 THEN
    RAISE EXCEPTION 'pass token refused: a new token is live and unprinted' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "pass_period" pp JOIN "pass" pa ON pa."id" = pp."pass_id"
     WHERE pp."pass_id" = NEW."pass_id" AND pa."cancelled_at" IS NULL
       AND pp."status"::text = (CASE NEW."reason"::text WHEN 'IMPORT' THEN 'IMPORTED' ELSE 'PAID' END)
  ) THEN
    RAISE EXCEPTION 'pass token refused: no QR until the pass is paid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "pass_token_insert_guard" BEFORE INSERT ON "pass_token" FOR EACH ROW EXECUTE FUNCTION "pass_token_insert_guard"();

CREATE FUNCTION "pass_token_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."pass_id" IS DISTINCT FROM OLD."pass_id" OR NEW."site_id" IS DISTINCT FROM OLD."site_id" OR NEW."token" IS DISTINCT FROM OLD."token"
     OR NEW."reason" IS DISTINCT FROM OLD."reason" OR NEW."issued_at" IS DISTINCT FROM OLD."issued_at" THEN
    RAISE EXCEPTION 'a pass token never changes';
  END IF;
  IF NEW."print_count" < OLD."print_count" THEN RAISE EXCEPTION 'pass token print_count only goes up'; END IF;
  IF OLD."first_printed_at" IS NOT NULL AND NEW."first_printed_at" IS DISTINCT FROM OLD."first_printed_at" THEN
    RAISE EXCEPTION 'pass token first_printed_at cannot change once set';
  END IF;
  IF OLD."revoked_at" IS NOT NULL AND (NEW."revoked_at" IS DISTINCT FROM OLD."revoked_at"
      OR NEW."revoked_by" IS DISTINCT FROM OLD."revoked_by" OR NEW."revoke_reason" IS DISTINCT FROM OLD."revoke_reason") THEN
    RAISE EXCEPTION 'a revoked pass token stays revoked';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "pass_token_guard" BEFORE UPDATE ON "pass_token" FOR EACH ROW EXECUTE FUNCTION "pass_token_guard"();
CREATE TRIGGER "pass_token_no_delete" BEFORE DELETE ON "pass_token" FOR EACH ROW EXECUTE FUNCTION "stored_file_frozen"();

-- 8. payment: for a ticket OR a pass period ------------------------------------------
ALTER TABLE "payment"
  ALTER COLUMN "ticket_id" DROP NOT NULL,
  ALTER COLUMN "gate_id" DROP NOT NULL,
  ADD COLUMN "pass_period_id" UUID;

ALTER TABLE "payment"
  -- Exactly one subject.
  ADD CONSTRAINT "payment_one_subject_check" CHECK (num_nonnulls("ticket_id", "pass_period_id") = 1),
  -- A booth for a ticket payment; a pass payment is taken in the portal.
  ADD CONSTRAINT "payment_gate_iff_ticket_check" CHECK (("gate_id" IS NOT NULL) = ("ticket_id" IS NOT NULL)),
  -- A pass payment's amount IS its period's amount (the freeze: ON UPDATE RESTRICT).
  ADD CONSTRAINT "payment_pass_period_id_amount_kobo_fkey" FOREIGN KEY ("pass_period_id", "amount_kobo")
    REFERENCES "pass_period" ("id", "amount_kobo") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX "payment_id_pass_period_id_key" ON "payment" ("id", "pass_period_id");
CREATE INDEX "payment_pass_period_id_idx" ON "payment" ("pass_period_id");

ALTER TABLE "pass_period"
  ADD CONSTRAINT "pass_period_paid_payment_id_id_fkey" FOREIGN KEY ("paid_payment_id", "id")
    REFERENCES "payment" ("id", "pass_period_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- One PENDING payment per operator applies to TICKET payments only: an admin's
-- pass payments never block anyone. Was (0001): WHERE status = 'PENDING'.
DROP INDEX "payment_one_pending_per_operator";
CREATE UNIQUE INDEX "payment_one_pending_per_operator" ON "payment" ("operator_id")
  WHERE "status" = 'PENDING' AND "ticket_id" IS NOT NULL;
-- No double payment for a pass period.
CREATE UNIQUE INDEX "payment_one_success_per_pass_period" ON "payment" ("pass_period_id") WHERE "status" = 'SUCCESS';
CREATE UNIQUE INDEX "payment_one_pending_per_pass_period" ON "payment" ("pass_period_id") WHERE "status" = 'PENDING';

-- A pass payment: taken by an ADMIN, for an UNPAID period of a pass not cancelled.
CREATE FUNCTION "payment_pass_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  operator_role text;
  target record;
BEGIN
  IF NEW."pass_period_id" IS NULL THEN RETURN NEW; END IF;
  SELECT "role"::text INTO operator_role FROM "app_user" WHERE "id" = NEW."operator_id";
  IF operator_role IS DISTINCT FROM 'ADMIN' THEN
    RAISE EXCEPTION 'pass payment refused: only an ADMIN takes a pass payment' USING ERRCODE = 'check_violation';
  END IF;
  SELECT pp."status"::text AS status, pa."cancelled_at", pa."site_id" INTO target
    FROM "pass_period" pp JOIN "pass" pa ON pa."id" = pp."pass_id"
   WHERE pp."id" = NEW."pass_period_id" FOR UPDATE OF pa;
  IF target.site_id IS DISTINCT FROM NEW."site_id" THEN
    RAISE EXCEPTION 'pass payment refused: the pass is of another site' USING ERRCODE = 'check_violation';
  END IF;
  IF target.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'pass payment refused: the pass is cancelled' USING ERRCODE = 'check_violation';
  END IF;
  IF target.status IS DISTINCT FROM 'UNPAID' THEN
    RAISE EXCEPTION 'pass payment refused: the period is not waiting for payment' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "payment_pass_insert_guard" BEFORE INSERT ON "payment" FOR EACH ROW EXECUTE FUNCTION "payment_pass_insert_guard"();

-- The payment guard: as 0008, plus pass_period_id never changes.
CREATE OR REPLACE FUNCTION "payment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  attention_changed boolean;
BEGIN
  IF NEW."ticket_id" IS DISTINCT FROM OLD."ticket_id" THEN RAISE EXCEPTION 'payment ticket_id cannot change'; END IF;
  IF NEW."pass_period_id" IS DISTINCT FROM OLD."pass_period_id" THEN RAISE EXCEPTION 'payment pass_period_id cannot change'; END IF;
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

-- 9. Settings --------------------------------------------------------------------------
-- The pass minimum amount: NULL = off (the default).
ALTER TABLE "site_setting" ADD COLUMN "pass_min_amount_kobo" INTEGER;
ALTER TABLE "site_setting"
  ADD CONSTRAINT "site_setting_pass_min_amount_kobo_check" CHECK ("pass_min_amount_kobo" IS NULL OR "pass_min_amount_kobo" > 0);

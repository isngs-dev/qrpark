-- PASS-3: a car with a paid sticker enters and leaves at the gates.
-- .evidence/PASS-3-plan.md (approved 2026-12-09) and docs/schema.md describe every rule below.
--
-- Written by hand (as 0003, 0008 and 0009): triggers, partial indexes and checks
-- that Prisma cannot express. The Prisma schema mirrors the tables and columns.
--
-- What it adds:
--   pass_visit      one row per visit (entry .. exit) or per unmatched exit; one open visit per pass
--   pass_valid_on   is a pass valid on a Lagos date (a PAID or IMPORTED period covers it, end inclusive)
--   scan_event      pass_id; kind ENTRY; the pass results
--   ticket/pass_token  a token is never in both tables
--
-- New enum values are compared as ::text below: Postgres refuses a value added in
-- the same transaction when it is used as an enum literal.

-- 1. Enum values ------------------------------------------------------------------
ALTER TYPE "scan_kind" ADD VALUE 'ENTRY';
ALTER TYPE "scan_result" ADD VALUE 'PASS_IN';
ALTER TYPE "scan_result" ADD VALUE 'PASS_OUT';
ALTER TYPE "scan_result" ADD VALUE 'PASS_OUT_FLAGGED';
ALTER TYPE "scan_result" ADD VALUE 'PASS_INSIDE';
ALTER TYPE "scan_result" ADD VALUE 'PASS_EXPIRED';
ALTER TYPE "scan_result" ADD VALUE 'PASS_CANCELLED';
ALTER TYPE "scan_result" ADD VALUE 'PASS_OK';
ALTER TYPE "scan_result" ADD VALUE 'PASS_NEEDS_NEW_APP';
ALTER TYPE "scan_result" ADD VALUE 'NOT_A_PASS';
ALTER TYPE "audit_action" ADD VALUE 'PASS_VISIT_CLOSED';

CREATE TYPE "pass_unmatched_exit" AS ENUM ('NO_OPEN_ENTRY', 'DUPLICATE_EXIT');

-- 2. pass_valid_on ----------------------------------------------------------------
-- True when a PAID or IMPORTED period of the pass covers the Lagos date d, the
-- end date included. Entry, check, exit and the tests all ask this one function.
CREATE FUNCTION "pass_valid_on"(p uuid, d date) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM "pass_period"
     WHERE "pass_id" = p AND "status"::text IN ('PAID', 'IMPORTED')
       AND d BETWEEN "start_date" AND "end_date"
  )
$$;

-- 3. pass_visit -------------------------------------------------------------------
CREATE TABLE "pass_visit" (
  "id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "pass_id" UUID NOT NULL,
  "entered_at" TIMESTAMPTZ(6),
  "entry_gate_id" UUID,
  "entry_operator_id" UUID,
  "entry_device_ref" TEXT,
  "exited_at" TIMESTAMPTZ(6),
  "exit_gate_id" UUID,
  "exit_operator_id" UUID,
  "exit_device_ref" TEXT,
  "closed_by_admin_id" UUID,
  "close_reason" TEXT,
  "expired_at_exit" BOOLEAN NOT NULL DEFAULT false,
  "unmatched_exit" "pass_unmatched_exit",
  "duplicate_of_visit_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "pass_visit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pass_visit_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_visit_pass_id_site_id_fkey" FOREIGN KEY ("pass_id", "site_id") REFERENCES "pass"("id", "site_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_visit_entry_gate_id_fkey" FOREIGN KEY ("entry_gate_id") REFERENCES "gate"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_visit_entry_operator_id_fkey" FOREIGN KEY ("entry_operator_id") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_visit_exit_gate_id_fkey" FOREIGN KEY ("exit_gate_id") REFERENCES "gate"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_visit_exit_operator_id_fkey" FOREIGN KEY ("exit_operator_id") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_visit_closed_by_admin_id_fkey" FOREIGN KEY ("closed_by_admin_id") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pass_visit_duplicate_of_visit_id_fkey" FOREIGN KEY ("duplicate_of_visit_id") REFERENCES "pass_visit"("id") ON DELETE RESTRICT ON UPDATE CASCADE,

  -- Every row is an entry, or an exit that matched no open visit (born closed).
  CONSTRAINT "pass_visit_kind_check" CHECK (("entered_at" IS NULL) = ("unmatched_exit" IS NOT NULL)),
  CONSTRAINT "pass_visit_unmatched_closed_check" CHECK ("unmatched_exit" IS NULL OR "exited_at" IS NOT NULL),
  CONSTRAINT "pass_visit_entry_fields_check" CHECK (
    ("entered_at" IS NULL) = ("entry_gate_id" IS NULL)
    AND ("entered_at" IS NULL) = ("entry_operator_id" IS NULL)
    AND ("entered_at" IS NULL) = ("entry_device_ref" IS NULL)
  ),
  -- A closed row was closed at a gate (gate, operator, device) or by an admin (admin, reason), never both.
  CONSTRAINT "pass_visit_exit_fields_check" CHECK (
    ("exit_gate_id" IS NULL) = ("exit_operator_id" IS NULL)
    AND ("exit_gate_id" IS NULL) = ("exit_device_ref" IS NULL)
    AND ("closed_by_admin_id" IS NULL) = ("close_reason" IS NULL)
    AND NOT ("exit_gate_id" IS NOT NULL AND "closed_by_admin_id" IS NOT NULL)
    AND ("exited_at" IS NULL) = ("exit_gate_id" IS NULL AND "closed_by_admin_id" IS NULL)
  ),
  CONSTRAINT "pass_visit_unmatched_at_gate_check" CHECK ("unmatched_exit" IS NULL OR "exit_gate_id" IS NOT NULL),
  CONSTRAINT "pass_visit_admin_not_expired_check" CHECK ("closed_by_admin_id" IS NULL OR NOT "expired_at_exit"),
  CONSTRAINT "pass_visit_duplicate_check" CHECK (("duplicate_of_visit_id" IS NOT NULL) = ("unmatched_exit" IS NOT DISTINCT FROM 'DUPLICATE_EXIT')),
  CONSTRAINT "pass_visit_order_check" CHECK ("entered_at" IS NULL OR "exited_at" IS NULL OR "exited_at" >= "entered_at"),
  CONSTRAINT "pass_visit_close_reason_check" CHECK ("close_reason" IS NULL OR char_length("close_reason") BETWEEN 1 AND 200),
  CONSTRAINT "pass_visit_device_ref_check" CHECK (
    ("entry_device_ref" IS NULL OR char_length("entry_device_ref") BETWEEN 1 AND 64)
    AND ("exit_device_ref" IS NULL OR char_length("exit_device_ref") BETWEEN 1 AND 64)
  )
);

-- One open visit per pass: the same sticker cannot be inside twice.
CREATE UNIQUE INDEX "pass_visit_one_open" ON "pass_visit" ("pass_id") WHERE "exited_at" IS NULL;
CREATE INDEX "pass_visit_site_id_entered_at_idx" ON "pass_visit" ("site_id", "entered_at");
CREATE INDEX "pass_visit_site_id_exited_at_idx" ON "pass_visit" ("site_id", "exited_at");
CREATE INDEX "pass_visit_pass_id_exited_at_idx" ON "pass_visit" ("pass_id", "exited_at");
CREATE INDEX "pass_visit_flagged_idx" ON "pass_visit" ("site_id", "exited_at")
  WHERE "expired_at_exit" OR "unmatched_exit" IS NOT NULL;

-- Insert: times are the database's (a device never supplies one); an entry only
-- for a pass not cancelled and valid on today's Lagos date; never born admin-closed.
CREATE FUNCTION "pass_visit_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."entered_at" IS NOT NULL AND NEW."entered_at" <> now() THEN
    RAISE EXCEPTION 'pass visit entered_at must be the database time' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."exited_at" IS NOT NULL AND NEW."exited_at" <> now() THEN
    RAISE EXCEPTION 'pass visit exited_at must be the database time' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."closed_by_admin_id" IS NOT NULL THEN
    RAISE EXCEPTION 'pass visit refused: an admin closes an open visit, never inserts one' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."entered_at" IS NOT NULL THEN
    IF NEW."exited_at" IS NOT NULL THEN
      RAISE EXCEPTION 'pass visit refused: an entry is born open' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM "pass" WHERE "id" = NEW."pass_id" AND "cancelled_at" IS NOT NULL) THEN
      RAISE EXCEPTION 'pass visit refused: the pass is cancelled' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT pass_valid_on(NEW."pass_id", lagos_date(now())) THEN
      RAISE EXCEPTION 'pass visit refused: the pass is not valid today' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW."duplicate_of_visit_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "pass_visit" WHERE "id" = NEW."duplicate_of_visit_id" AND "pass_id" = NEW."pass_id"
  ) THEN
    RAISE EXCEPTION 'pass visit refused: a duplicate exit repeats a visit of the same pass' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "pass_visit_insert_guard" BEFORE INSERT ON "pass_visit" FOR EACH ROW EXECUTE FUNCTION "pass_visit_insert_guard"();

-- Update: the only change is the close of an open visit, once, at the database time.
CREATE FUNCTION "pass_visit_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."exited_at" IS NOT NULL THEN
    RAISE EXCEPTION 'a closed pass visit never changes';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."site_id" IS DISTINCT FROM OLD."site_id"
     OR NEW."pass_id" IS DISTINCT FROM OLD."pass_id" OR NEW."entered_at" IS DISTINCT FROM OLD."entered_at"
     OR NEW."entry_gate_id" IS DISTINCT FROM OLD."entry_gate_id"
     OR NEW."entry_operator_id" IS DISTINCT FROM OLD."entry_operator_id"
     OR NEW."entry_device_ref" IS DISTINCT FROM OLD."entry_device_ref"
     OR NEW."unmatched_exit" IS DISTINCT FROM OLD."unmatched_exit"
     OR NEW."duplicate_of_visit_id" IS DISTINCT FROM OLD."duplicate_of_visit_id"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'a pass visit''s entry never changes';
  END IF;
  IF NEW."exited_at" IS NULL OR NEW."exited_at" <> now() THEN
    RAISE EXCEPTION 'a pass visit changes only by closing, at the database time';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "pass_visit_guard" BEFORE UPDATE ON "pass_visit" FOR EACH ROW EXECUTE FUNCTION "pass_visit_guard"();
CREATE TRIGGER "pass_visit_no_delete" BEFORE DELETE ON "pass_visit" FOR EACH ROW EXECUTE FUNCTION "stored_file_frozen"();

-- 4. scan_event -------------------------------------------------------------------
ALTER TABLE "scan_event" ADD COLUMN "pass_id" UUID;
ALTER TABLE "scan_event"
  ADD CONSTRAINT "scan_event_pass_id_site_id_fkey" FOREIGN KEY ("pass_id", "site_id") REFERENCES "pass"("id", "site_id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "scan_event_pass_id_idx" ON "scan_event" ("pass_id");

ALTER TABLE "scan_event" DROP CONSTRAINT "scan_event_result_by_kind_check";
ALTER TABLE "scan_event" DROP CONSTRAINT "scan_event_ticket_by_result_check";
ALTER TABLE "scan_event"
  -- Which results each kind of scan may record. Ticket results are as before
  -- (ACTIVE only for a check, VALID only at exit).
  ADD CONSTRAINT "scan_event_result_by_kind_check" CHECK (
    CASE "kind"::text
      WHEN 'ENTRY' THEN "result"::text IN ('PASS_IN', 'PASS_INSIDE', 'PASS_EXPIRED', 'PASS_CANCELLED', 'NOT_A_PASS', 'NOT_FOUND', 'INVALID_QR')
      WHEN 'EXIT' THEN "result"::text IN ('VALID', 'ALREADY_USED', 'EXPIRED', 'PAYMENT_REQUIRED', 'NOT_FOUND', 'INVALID_QR',
                                          'PASS_OUT', 'PASS_OUT_FLAGGED', 'PASS_NEEDS_NEW_APP')
      WHEN 'CHECK' THEN "result"::text IN ('ACTIVE', 'ALREADY_USED', 'EXPIRED', 'PAYMENT_REQUIRED', 'NOT_FOUND', 'INVALID_QR',
                                           'PASS_OK', 'PASS_EXPIRED', 'PASS_CANCELLED', 'PASS_NEEDS_NEW_APP')
      ELSE false
    END
  ),
  -- A scan names its ticket exactly when it found one, and its pass exactly when it found one.
  ADD CONSTRAINT "scan_event_ticket_by_result_check" CHECK (
    ("ticket_id" IS NOT NULL) = ("result"::text IN ('VALID', 'ACTIVE', 'ALREADY_USED', 'EXPIRED', 'PAYMENT_REQUIRED', 'NOT_A_PASS'))
  ),
  ADD CONSTRAINT "scan_event_pass_by_result_check" CHECK (("pass_id" IS NOT NULL) = ("result"::text LIKE 'PASS\_%'));

-- 5. A token is never in both tables ----------------------------------------------
-- Both are 256 random bits, so a clash will not happen; this makes a stored clash
-- impossible rather than improbable. (Two inserts of one token into the two
-- tables in the same instant would need that 256-bit clash AND the same moment;
-- an advisory lock per row was tried and dropped: a bulk insert of tickets ran out
-- of lock slots.) The error is a plain exception, not a unique violation, so the
-- ticket issuer never mistakes it for an idempotent replay.
CREATE FUNCTION "token_unique_across_tables"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'ticket' THEN
    IF EXISTS (SELECT 1 FROM "pass_token" WHERE "token" = NEW."token") THEN
      RAISE EXCEPTION 'token refused: already a pass token';
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM "ticket" WHERE "token" = NEW."token") THEN
      RAISE EXCEPTION 'token refused: already a ticket token';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ticket_token_unique_across_tables" BEFORE INSERT ON "ticket"
  FOR EACH ROW EXECUTE FUNCTION "token_unique_across_tables"();
CREATE TRIGGER "pass_token_unique_across_tables" BEFORE INSERT ON "pass_token"
  FOR EACH ROW EXECUTE FUNCTION "token_unique_across_tables"();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ticket" t JOIN "pass_token" p ON p."token" = t."token") THEN
    RAISE EXCEPTION '0010: a token is in both ticket and pass_token; resolve before migrating';
  END IF;
END;
$$;

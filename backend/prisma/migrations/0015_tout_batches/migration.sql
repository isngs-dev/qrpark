-- TOUT-1: Tout's batches of cash slots. Adds only: three settings with defaults, one table, its
-- guard, four audit actions and one partial index. No existing row changes; nothing here touches a
-- payment, a ticket or a pass, and the cash payment path never reads or writes anything of Tout's.
--
-- The count of a batch is never stored: it is read from the cash payments themselves
-- (method CASH, status SUCCESS, paid_at in [started_at, the next batch's started_at)).

-- New audit actions. Not used inside this migration (a value added in a transaction cannot be).
ALTER TYPE "audit_action" ADD VALUE 'TOUT_BATCH_STARTED';
ALTER TYPE "audit_action" ADD VALUE 'TOUT_BATCH_SIZE_CHANGED';
ALTER TYPE "audit_action" ADD VALUE 'TOUT_HANDED_OVER';
ALTER TYPE "audit_action" ADD VALUE 'TOUT_HANDED_OVER_UNDONE';

-- The settings for the NEXT batch (each batch keeps its own copy). Defaults keep the existing row valid.
ALTER TABLE "site_setting" ADD COLUMN     "tout_batch_size" INTEGER NOT NULL DEFAULT 50,
ADD COLUMN     "tout_include_pass_cash" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "tout_warn_left" INTEGER NOT NULL DEFAULT 10;
ALTER TABLE "site_setting" ADD CONSTRAINT "site_setting_tout_batch_size_check" CHECK ("tout_batch_size" BETWEEN 1 AND 1000);
ALTER TABLE "site_setting" ADD CONSTRAINT "site_setting_tout_warn_left_check" CHECK ("tout_warn_left" BETWEEN 0 AND 1000);

-- CreateTable
CREATE TABLE "tout_batch" (
    "id" UUID NOT NULL,
    "site_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "size" INTEGER NOT NULL,
    "include_pass_cash" BOOLEAN NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_by" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "handed_over_at" TIMESTAMPTZ(6),
    "handed_over_by" UUID,
    "handed_over_count" INTEGER,
    "handed_over_kobo" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "tout_batch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tout_batch_idempotency_key_key" ON "tout_batch"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "tout_batch_site_id_seq_key" ON "tout_batch"("site_id", "seq");

-- AddForeignKey
ALTER TABLE "tout_batch" ADD CONSTRAINT "tout_batch_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tout_batch" ADD CONSTRAINT "tout_batch_started_by_fkey" FOREIGN KEY ("started_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tout_batch" ADD CONSTRAINT "tout_batch_handed_over_by_fkey" FOREIGN KEY ("handed_over_by") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The rules Prisma cannot express.
ALTER TABLE "tout_batch" ADD CONSTRAINT "tout_batch_seq_check" CHECK ("seq" >= 1);
ALTER TABLE "tout_batch" ADD CONSTRAINT "tout_batch_size_check" CHECK ("size" BETWEEN 1 AND 1000);
ALTER TABLE "tout_batch" ADD CONSTRAINT "tout_batch_idempotency_key_check" CHECK (char_length("idempotency_key") BETWEEN 1 AND 100);
-- The handed-over mark is whole or absent: who, when, and the snapshot (payments, kobo) together.
ALTER TABLE "tout_batch" ADD CONSTRAINT "tout_batch_mark_check" CHECK (
  ("handed_over_at" IS NULL AND "handed_over_by" IS NULL AND "handed_over_count" IS NULL AND "handed_over_kobo" IS NULL)
  OR ("handed_over_at" IS NOT NULL AND "handed_over_by" IS NOT NULL AND "handed_over_count" >= 0 AND "handed_over_kobo" >= 0
      AND "handed_over_at" >= "started_at"));

-- tout_batch_guard:
--   INSERT: recorded by an ADMIN of the site; the next seq; after the site's latest batch; no mark yet.
--   UPDATE: id, site, seq, started_at, started_by, include_pass_cash, the key and created_at never
--     change; the size changes only on the site's latest batch; while a mark stands its who, when
--     and snapshot never change (an undo removes the whole mark; a new mark is a new snapshot);
--     a mark is set by an ADMIN of the site.
--   DELETE: refused (nothing operational is deleted).
CREATE FUNCTION "tout_batch_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  last_seq integer;
  last_start timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tout_batch: a batch is never deleted';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM app_user u WHERE u.id = NEW.started_by AND u.site_id = NEW.site_id AND u.role::text = 'ADMIN') THEN
      RAISE EXCEPTION 'tout_batch: a batch is recorded by an ADMIN of its site';
    END IF;
    SELECT max(b.seq), max(b.started_at) INTO last_seq, last_start FROM tout_batch b WHERE b.site_id = NEW.site_id;
    IF NEW.seq <> coalesce(last_seq, 0) + 1 THEN
      RAISE EXCEPTION 'tout_batch: batches are numbered in order (expected %)', coalesce(last_seq, 0) + 1;
    END IF;
    IF last_start IS NOT NULL AND NEW.started_at <= last_start THEN
      RAISE EXCEPTION 'tout_batch: a batch starts after the latest one';
    END IF;
    IF NEW.handed_over_at IS NOT NULL THEN
      RAISE EXCEPTION 'tout_batch: a new batch has no handed-over mark';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.site_id IS DISTINCT FROM OLD.site_id OR NEW.seq IS DISTINCT FROM OLD.seq
     OR NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.started_by IS DISTINCT FROM OLD.started_by
     OR NEW.include_pass_cash IS DISTINCT FROM OLD.include_pass_cash OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'tout_batch: a batch keeps its number, start, starter, pass-cash rule and key';
  END IF;
  IF NEW.size IS DISTINCT FROM OLD.size
     AND EXISTS (SELECT 1 FROM tout_batch b WHERE b.site_id = OLD.site_id AND b.seq > OLD.seq) THEN
    RAISE EXCEPTION 'tout_batch: only the latest batch''s size can be corrected';
  END IF;
  IF OLD.handed_over_at IS NOT NULL AND NEW.handed_over_at IS NOT NULL
     AND (NEW.handed_over_at IS DISTINCT FROM OLD.handed_over_at OR NEW.handed_over_by IS DISTINCT FROM OLD.handed_over_by
          OR NEW.handed_over_count IS DISTINCT FROM OLD.handed_over_count OR NEW.handed_over_kobo IS DISTINCT FROM OLD.handed_over_kobo) THEN
    RAISE EXCEPTION 'tout_batch: while a handed-over mark stands, its snapshot never changes';
  END IF;
  IF NEW.handed_over_by IS NOT NULL AND NEW.handed_over_by IS DISTINCT FROM OLD.handed_over_by
     AND NOT EXISTS (SELECT 1 FROM app_user u WHERE u.id = NEW.handed_over_by AND u.site_id = NEW.site_id AND u.role::text = 'ADMIN') THEN
    RAISE EXCEPTION 'tout_batch: cash is marked handed over by an ADMIN of the site';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "tout_batch_guard" BEFORE INSERT OR UPDATE OR DELETE ON "tout_batch"
  FOR EACH ROW EXECUTE FUNCTION "tout_batch_guard"();

-- The Tout page counts cash payments by paid_at; this keeps it cheap. Changes no row.
CREATE INDEX "payment_cash_paid_idx" ON "payment" ("site_id", "paid_at") WHERE "method" = 'CASH' AND "status" = 'SUCCESS';

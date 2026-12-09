import { Injectable } from '@nestjs/common';
import type { Db } from './scan-store';
import { coverage, type Coverage } from './pass-coverage';

/**
 * PASS-3: every database statement a pass scan makes, and nothing else.
 *
 *   findLive    the pass of a LIVE sticker token (a revoked token finds nothing)
 *   read        what an operator may see, and the coverage; never writes
 *   enter       THE one statement that opens a visit (INSERT ... SELECT ...
 *               ON CONFLICT DO NOTHING on pass_visit_one_open)
 *   openVisit   the open visit, if any (a read)
 *   lockPass    orders the exits of one pass (FOR NO KEY UPDATE)
 *   closeOpen   THE one conditional UPDATE that closes the open visit
 *   lastGateExit  the pass's latest exit AT A GATE within 2 minutes (an admin
 *               close never starts the duplicate window)
 *   unmatched   an exit row that matched no open visit (NO_OPEN_ENTRY or
 *               DUPLICATE_EXIT), born closed
 *
 * Every time is the database's now(), every date lagos_today(). The token is a
 * bound parameter, never part of the SQL text, so an error cannot carry it.
 */

/** The five things a gate shows about a pass. Never phone, email, receipt, id or token. */
export interface PassSummary {
  holderName: string;
  customerCategory: { code: string; name: string };
  plate: string;
  vehicleType: string;
  validUntil: string | null;
}

export interface PassRead {
  passId: string;
  cancelled: boolean;
  today: string;
  coverage: Coverage;
  summary: PassSummary;
}

export interface Place {
  code: string;
  name: string;
}

export interface OpenVisit {
  id: string;
  enteredAt: Date;
  entryGate: Place;
  /** The same operator entered this pass within the last 5 minutes (the "went through" note). */
  enteredByYouRecently: boolean;
}

export interface Closed {
  id: string;
  enteredAt: Date;
  entryGate: Place;
  exitedAt: Date;
  expiredAtExit: boolean;
}

export interface GateExit {
  id: string;
  exitedAt: Date;
  exitGate: Place;
}

/** The duplicate window: a second gate exit within this many minutes of the last one. */
export const DUPLICATE_WINDOW_MINUTES = 2;
/** The "your last attempt went through" note: the same operator, within this many minutes. */
export const WENT_THROUGH_MINUTES = 5;

@Injectable()
export class PassGateStore {
  async findLive(db: Db, input: { siteId: string; token: string }): Promise<string | null> {
    const rows = await db.$queryRawUnsafe<Array<{ pass_id: string }>>(
      `SELECT pass_id::text AS pass_id FROM pass_token
        WHERE token = $1 AND site_id = $2::uuid AND revoked_at IS NULL`,
      input.token,
      input.siteId,
    );
    return rows[0]?.pass_id ?? null;
  }

  async read(db: Db, passId: string): Promise<PassRead> {
    const [p] = await db.$queryRawUnsafe<
      Array<{ holder_name: string; plate: string; cancelled: boolean; cc_code: string; cc_name: string; vehicle_type: string; today: string }>
    >(
      `SELECT p.holder_name, p.plate, p.cancelled_at IS NOT NULL AS cancelled,
              cc.code AS cc_code, cc.name AS cc_name, vc.name AS vehicle_type, lagos_today()::text AS today
         FROM pass p
         JOIN customer_category cc ON cc.id = p.customer_category_id
         JOIN vehicle_category vc ON vc.id = p.vehicle_category_id
        WHERE p.id = $1::uuid`,
      passId,
    );
    const periods = await db.$queryRawUnsafe<Array<{ start_date: string; end_date: string }>>(
      `SELECT start_date::text AS start_date, end_date::text AS end_date FROM pass_period
        WHERE pass_id = $1::uuid AND status::text IN ('PAID', 'IMPORTED')`,
      passId,
    );
    const cov = coverage(periods.map((r) => ({ startDate: r.start_date, endDate: r.end_date })), p.today);
    return {
      passId,
      cancelled: p.cancelled,
      today: p.today,
      coverage: cov,
      summary: {
        holderName: p.holder_name,
        customerCategory: { code: p.cc_code, name: p.cc_name },
        plate: p.plate,
        vehicleType: p.vehicle_type,
        validUntil: cov.validUntil,
      },
    };
  }

  /**
   * Open a visit if, and only if, the pass is not cancelled, a PAID or IMPORTED
   * period covers today's Lagos date, and it has no open visit, in ONE
   * statement. Two entry devices at once: the unique index lets one insert;
   * the other waits for it, then does nothing. Null when nothing was inserted.
   */
  async enter(
    db: Db,
    input: { passId: string; gateId: string; operatorId: string; deviceRef: string },
  ): Promise<{ id: string; enteredAt: Date } | null> {
    const rows = await db.$queryRawUnsafe<Array<{ id: string; entered_at: Date }>>(
      `INSERT INTO pass_visit (id, site_id, pass_id, entered_at, entry_gate_id, entry_operator_id, entry_device_ref, created_at)
       SELECT gen_random_uuid(), p.site_id, p.id, now(), $2::uuid, $3::uuid, $4, now()
         FROM pass p
        WHERE p.id = $1::uuid AND p.cancelled_at IS NULL AND pass_valid_on(p.id, lagos_today())
       ON CONFLICT (pass_id) WHERE exited_at IS NULL DO NOTHING
       RETURNING id::text AS id, entered_at`,
      input.passId,
      input.gateId,
      input.operatorId,
      input.deviceRef,
    );
    return rows[0] ? { id: rows[0].id, enteredAt: rows[0].entered_at } : null;
  }

  async openVisit(db: Db, passId: string, operatorId: string): Promise<OpenVisit | null> {
    const rows = await db.$queryRawUnsafe<Array<{ id: string; entered_at: Date; code: string; name: string; recent_mine: boolean }>>(
      `SELECT v.id::text AS id, v.entered_at, g.code, g.name,
              (v.entry_operator_id = $2::uuid AND v.entered_at >= now() - make_interval(mins => ${WENT_THROUGH_MINUTES})) AS recent_mine
         FROM pass_visit v JOIN gate g ON g.id = v.entry_gate_id
        WHERE v.pass_id = $1::uuid AND v.exited_at IS NULL`,
      passId,
      operatorId,
    );
    const r = rows[0];
    return r ? { id: r.id, enteredAt: r.entered_at, entryGate: { code: r.code, name: r.name }, enteredByYouRecently: r.recent_mine } : null;
  }

  /** Orders every exit of this pass behind the one in progress. NO KEY: the visit rows' keys to the pass are not blocked. */
  async lockPass(db: Db, passId: string): Promise<void> {
    await db.$queryRawUnsafe(`SELECT 1 FROM pass WHERE id = $1::uuid FOR NO KEY UPDATE`, passId);
  }

  /** Close the open visit, in ONE conditional statement. Null when there was none. */
  async closeOpen(
    db: Db,
    input: { passId: string; gateId: string; operatorId: string; deviceRef: string },
  ): Promise<Closed | null> {
    const rows = await db.$queryRawUnsafe<Array<{ id: string; entered_at: Date; exited_at: Date; expired_at_exit: boolean; code: string; name: string }>>(
      `WITH closed AS (
         UPDATE pass_visit
            SET exited_at = now(), exit_gate_id = $2::uuid, exit_operator_id = $3::uuid, exit_device_ref = $4,
                expired_at_exit = NOT pass_valid_on(pass_id, lagos_today())
          WHERE pass_id = $1::uuid AND exited_at IS NULL
          RETURNING id, entered_at, exited_at, expired_at_exit, entry_gate_id
       )
       SELECT c.id::text AS id, c.entered_at, c.exited_at, c.expired_at_exit, g.code, g.name
         FROM closed c JOIN gate g ON g.id = c.entry_gate_id`,
      input.passId,
      input.gateId,
      input.operatorId,
      input.deviceRef,
    );
    const r = rows[0];
    return r
      ? { id: r.id, enteredAt: r.entered_at, entryGate: { code: r.code, name: r.name }, exitedAt: r.exited_at, expiredAtExit: r.expired_at_exit }
      : null;
  }

  async lastGateExit(db: Db, passId: string): Promise<GateExit | null> {
    const rows = await db.$queryRawUnsafe<Array<{ id: string; exited_at: Date; code: string; name: string }>>(
      `SELECT v.id::text AS id, v.exited_at, g.code, g.name
         FROM pass_visit v JOIN gate g ON g.id = v.exit_gate_id
        WHERE v.pass_id = $1::uuid AND v.exit_gate_id IS NOT NULL
          AND v.exited_at >= now() - make_interval(mins => ${DUPLICATE_WINDOW_MINUTES})
        ORDER BY v.exited_at DESC, v.created_at DESC
        LIMIT 1`,
      passId,
    );
    const r = rows[0];
    return r ? { id: r.id, exitedAt: r.exited_at, exitGate: { code: r.code, name: r.name } } : null;
  }

  async unmatched(
    db: Db,
    input: {
      siteId: string;
      passId: string;
      gateId: string;
      operatorId: string;
      deviceRef: string;
      kind: 'NO_OPEN_ENTRY' | 'DUPLICATE_EXIT';
      duplicateOf: string | null;
    },
  ): Promise<{ id: string; exitedAt: Date; expiredAtExit: boolean }> {
    const [r] = await db.$queryRawUnsafe<Array<{ id: string; exited_at: Date; expired_at_exit: boolean }>>(
      `INSERT INTO pass_visit (id, site_id, pass_id, exited_at, exit_gate_id, exit_operator_id, exit_device_ref,
                               expired_at_exit, unmatched_exit, duplicate_of_visit_id, created_at)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, now(), $3::uuid, $4::uuid, $5,
               NOT pass_valid_on($2::uuid, lagos_today()), $6::pass_unmatched_exit, $7::uuid, now())
       RETURNING id::text AS id, exited_at, expired_at_exit`,
      input.siteId,
      input.passId,
      input.gateId,
      input.operatorId,
      input.deviceRef,
      input.kind,
      input.duplicateOf,
    );
    return { id: r.id, exitedAt: r.exited_at, expiredAtExit: r.expired_at_exit };
  }
}

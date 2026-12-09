import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { SiteService } from '../site.service';
import { AuditService } from '../audit/audit.service';
import { parseRange } from '../reports/report-rules';
import { addDays } from '../scans/pass-coverage';
import { cleanCancelReason } from './pass-rules';

/**
 * PASS-3: pass visits in the Admin Portal (docs/api.md, "Admin: pass visits").
 * ADMIN only. Read-only except "Close this visit": a visit left open by a
 * missed exit scan, closed with a required reason, audited, in one
 * conditional UPDATE. An admin close never starts the 2-minute duplicate
 * window (only a gate exit does: PassGateStore.lastGateExit).
 */

export type VisitState = 'inside' | 'closed' | 'flagged';
export const VISIT_STATES: readonly VisitState[] = ['inside', 'closed', 'flagged'];
/** Default range of Closed and Flagged: the last 7 Lagos days, today included. */
export const DEFAULT_RANGE_DAYS = 7;
const PAGE_SIZE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLUMNS = `
  v.id::text AS id, p.id::text AS pass_id, p.holder_name, p.plate, cc.code AS cc_code, cc.name AS cc_name,
  v.entered_at, eg.code AS eg_code, eg.name AS eg_name, eo.id::text AS eo_id, eo.name AS eo_name, eo.deleted_at AS eo_del,
  v.exited_at, xg.code AS xg_code, xg.name AS xg_name, xo.id::text AS xo_id, xo.name AS xo_name, xo.deleted_at AS xo_del,
  ad.id::text AS ad_id, ad.name AS ad_name, ad.deleted_at AS ad_del, v.close_reason,
  v.expired_at_exit, v.unmatched_exit::text AS unmatched_exit, v.duplicate_of_visit_id::text AS dup_id, dv.exited_at AS dup_exited_at,
  (v.entered_at IS NOT NULL AND lagos_date(v.entered_at) < lagos_today()) AS from_earlier_day`;
const FROM = `
  pass_visit v
  JOIN pass p ON p.id = v.pass_id
  JOIN customer_category cc ON cc.id = p.customer_category_id
  LEFT JOIN gate eg ON eg.id = v.entry_gate_id
  LEFT JOIN app_user eo ON eo.id = v.entry_operator_id
  LEFT JOIN gate xg ON xg.id = v.exit_gate_id
  LEFT JOIN app_user xo ON xo.id = v.exit_operator_id
  LEFT JOIN app_user ad ON ad.id = v.closed_by_admin_id
  LEFT JOIN pass_visit dv ON dv.id = v.duplicate_of_visit_id`;
const FLAGGED = `(v.expired_at_exit OR v.unmatched_exit IS NOT NULL)`;

type Row = Record<string, any>;

const person = (id: string | null, name: string | null, deletedAt: Date | null) =>
  id ? { id, name: deletedAt ? `${name} (deleted)` : (name as string) } : null;

export function visitRow(r: Row) {
  return {
    id: r.id as string,
    pass: {
      id: r.pass_id as string,
      holderName: r.holder_name as string,
      plate: r.plate as string,
      customerCategory: { code: r.cc_code as string, name: r.cc_name as string },
    },
    entry: r.entered_at
      ? { at: r.entered_at as Date, gate: { code: r.eg_code as string, name: r.eg_name as string }, operator: person(r.eo_id, r.eo_name, r.eo_del) }
      : null,
    exit: r.xg_code
      ? { at: r.exited_at as Date, gate: { code: r.xg_code as string, name: r.xg_name as string }, operator: person(r.xo_id, r.xo_name, r.xo_del) }
      : null,
    closedByAdmin: r.ad_id ? { at: r.exited_at as Date, by: person(r.ad_id, r.ad_name, r.ad_del), reason: r.close_reason as string } : null,
    open: r.exited_at === null,
    expiredAtExit: r.expired_at_exit as boolean,
    unmatchedExit: (r.unmatched_exit as 'NO_OPEN_ENTRY' | 'DUPLICATE_EXIT' | null) ?? null,
    duplicateOf: r.dup_id ? { visitId: r.dup_id as string, exitedAt: r.dup_exited_at as Date } : null,
    flagged: Boolean(r.expired_at_exit) || r.unmatched_exit !== null,
    /** Open, and entered on an earlier Lagos date than today: a likely missed exit scan. */
    fromEarlierDay: r.exited_at === null && Boolean(r.from_earlier_day),
  };
}

@Injectable()
export class PassVisitsService {
  private readonly logger = new Logger(PassVisitsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
  ) {}

  private async today(): Promise<string> {
    const [r] = await this.prisma.$queryRawUnsafe<Array<{ d: string }>>(`SELECT lagos_today()::text AS d`);
    return r.d;
  }

  /**
   * inside: every open visit, oldest first, no date range; counts of open
   * visits and of those entered on an earlier Lagos day. closed / flagged: by
   * the Lagos date of the exit, default the last 7 days; newest first.
   */
  async list(q: { state?: string; from?: string; to?: string; q?: string; page?: string }) {
    const siteId = await this.site.getId();
    const state = (q.state ?? 'inside') as VisitState;
    if (!VISIT_STATES.includes(state)) throw new BadRequestException(`state: one of ${VISIT_STATES.join(', ')}.`);
    const page = q.page === undefined ? 1 : Number(q.page);
    if (!Number.isInteger(page) || page < 1) throw new BadRequestException('page must be a whole number from 1.');

    const today = await this.today();
    const params: unknown[] = [siteId];
    const where = ['v.site_id = $1::uuid'];
    let range: { from: string; to: string } | null = null;
    if (state === 'inside') {
      where.push('v.exited_at IS NULL');
    } else {
      range =
        q.from === undefined && q.to === undefined
          ? { from: addDays(today, 1 - DEFAULT_RANGE_DAYS), to: today }
          : parseRange({ from: q.from, to: q.to }, today, false);
      params.push(range.from, range.to);
      where.push('v.exited_at IS NOT NULL', `lagos_date(v.exited_at) BETWEEN $2::date AND $3::date`);
      if (state === 'flagged') where.push(FLAGGED);
    }
    const term = q.q?.trim();
    if (term) {
      if (term.length > 100) throw new BadRequestException('q is at most 100 characters.');
      params.push(term, term.replace(/[^A-Za-z0-9]/g, '').toUpperCase());
      const a = params.length - 1;
      where.push(`(p.holder_name ILIKE '%' || $${a} || '%' OR (length($${a + 1}) >= 2 AND p.plate_norm LIKE '%' || $${a + 1} || '%'))`);
    }
    const order = state === 'inside' ? 'v.entered_at ASC' : 'v.exited_at DESC, v.created_at DESC';
    const sqlWhere = where.join(' AND ');
    const [{ total }] = await this.prisma.$queryRawUnsafe<Array<{ total: number }>>(
      `SELECT count(*)::int AS total FROM ${FROM} WHERE ${sqlWhere}`,
      ...params,
    );
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT ${COLUMNS} FROM ${FROM} WHERE ${sqlWhere} ORDER BY ${order} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      ...params,
    );
    const [counts] = await this.prisma.$queryRawUnsafe<Array<{ inside: number; earlier: number }>>(
      `SELECT count(*)::int AS inside, count(*) FILTER (WHERE lagos_date(entered_at) < lagos_today())::int AS earlier
         FROM pass_visit WHERE site_id = $1::uuid AND exited_at IS NULL`,
      siteId,
    );
    return {
      state,
      today,
      range,
      counts: { insideNow: counts.inside, insideFromEarlierDay: counts.earlier },
      total,
      page,
      pageSize: PAGE_SIZE,
      rows: rows.map(visitRow),
    };
  }

  /** A pass's latest visits (for its page) and whether it is inside now. */
  async forPass(passId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT ${COLUMNS} FROM ${FROM} WHERE v.pass_id = $1::uuid
        ORDER BY COALESCE(v.entered_at, v.exited_at) DESC, v.created_at DESC LIMIT 50`,
      passId,
    );
    const visits = rows.map(visitRow);
    const open = visits.find((v) => v.open) ?? null;
    return {
      insideNow: open ? { visitId: open.id, since: open.entry!.at, gate: open.entry!.gate, fromEarlierDay: open.fromEarlierDay } : null,
      visits,
    };
  }

  /** Close a visit left open: reason required, audited, one conditional UPDATE. */
  async close(visitId: string, reasonInput: unknown, actorId: string) {
    const siteId = await this.site.getId();
    const reason = cleanCancelReason(reasonInput);
    if (!UUID.test(visitId)) throw new NotFoundException('Unknown visit');
    await this.prisma.$transaction(async (tx) => {
      const closed = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE pass_visit SET exited_at = now(), closed_by_admin_id = $3::uuid, close_reason = $4
          WHERE id = $1::uuid AND site_id = $2::uuid AND exited_at IS NULL
          RETURNING id::text AS id`,
        visitId,
        siteId,
        actorId,
        reason,
      );
      if (closed.length === 0) {
        const [was] = await tx.$queryRawUnsafe<Row[]>(`SELECT ${COLUMNS} FROM ${FROM} WHERE v.id = $1::uuid AND v.site_id = $2::uuid`, visitId, siteId);
        if (!was) throw new NotFoundException('Unknown visit');
        const v = visitRow(was);
        const how = v.closedByAdmin
          ? `by ${v.closedByAdmin.by?.name ?? 'an admin'}`
          : v.exit
            ? `at ${v.exit.gate.name}${v.exit.operator ? ` by ${v.exit.operator.name}` : ''}`
            : '';
        throw new ConflictException({ message: `This visit is already closed ${how}`.trim(), closedAt: v.closedByAdmin?.at ?? v.exit?.at ?? null });
      }
      await this.audit.record({ client: tx, actorId, action: 'PASS_VISIT_CLOSED', targetType: 'pass_visit', targetId: visitId, detail: { reason } });
    });
    this.logger.log(`Pass visit ${visitId} closed by admin ${actorId}`);
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT ${COLUMNS} FROM ${FROM} WHERE v.id = $1::uuid`, visitId);
    return visitRow(row);
  }
}

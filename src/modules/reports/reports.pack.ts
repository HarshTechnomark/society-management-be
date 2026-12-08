import { Society } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { AppError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { PAGE_H, PdfDoc } from '../platform-billing/platform-billing.pdf-writer';
import { featureAllowed, getEntitlements } from '../subscriptions/entitlements.service';
import {
  ENT,
  ERR,
  LIMITS,
  PACK_SECTIONS,
  PERM,
  type ExportFormat,
  type PackSection,
} from './reports.constants';
import { monthRange, societyToday } from './reports.dates';
import { read, readers, readOpts } from './reports.readers';
import { reportMeta } from './reports.registry';
import { localStamp } from './reports.writers';

/**
 * Part 24.5: the committee pack PDF (5.3.1 `advanced.committee_pack`, F19, US-24-10, T24-53), behind the `renderCommitteePack` seam that
 * the export job (24.4) calls. Each section reads its owner functions through `readers()` with the job deadline; a section the plan or the
 * requester's permissions (`ctx.permissions`) do not allow is left out; a section whose reader fails or times out prints
 * "Data unavailable" and is returned in `failedSections`. Always masked (BR-24-15): no phone, e-mail or PAN is printed.
 */

/** Section → the report it is rendered from (its `requires`, set key and source features gate the section). */
const SECTION_REPORT: Record<PackSection, string | null> = {
  balance: null,
  collection: 'finance.collection_summary',
  ageing: 'finance.ageing_by_unit',
  defaulters_top10: 'finance.defaulters',
  expense_by_head: 'finance.expense_by_head',
  helpdesk: 'ops.helpdesk_sla',
  visitors: 'security.gate_traffic',
  compliance: 'ops.compliance_status',
};
export const SECTION_TITLE: Record<PackSection, string> = {
  balance: 'Society balance',
  collection: 'Collection',
  ageing: 'Dues ageing',
  defaulters_top10: 'Top 10 defaulters',
  expense_by_head: 'Expense by head',
  helpdesk: 'Helpdesk',
  visitors: 'Visitors',
  compliance: 'Compliance',
};
export const DATA_UNAVAILABLE = 'Data unavailable';

/** Permissions and plan keys of a section (11.6: unavailable sections are disabled in the builder and left out here). */
export function sectionGate(section: PackSection): {
  requires: readonly string[];
  features: readonly string[];
} {
  const key = SECTION_REPORT[section];
  if (!key) return { requires: [PERM.accountsView], features: [ENT.liveSocietyBalance] };
  const m = reportMeta(key)!;
  return { requires: m.requires, features: [m.setKey, ...m.sourceFeatures] };
}

const n = (v: unknown): number => Number(v ?? 0);
export const rupees = (paise: number): string =>
  `Rs. ${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const count = (v: unknown) => String(n(v));
const pct = (v: unknown) => (v === null || v === undefined ? '-' : `${String(v)}%`);

interface Block {
  /** Label / value lines. */
  lines?: [string, string][];
  table?: { head: string[]; rows: string[][]; right?: number[] };
  note?: string;
}
interface Period {
  societyId: number;
  month: string;
  from: string;
  to: string;
  deadlineMs: number;
}

const SECTION_READ: Record<PackSection, (p: Period) => Promise<Block>> = {
  async balance(p) {
    const b = await read(() => readers().balance.get(p.societyId), p.deadlineMs);
    return {
      lines: [
        ['Total balance', rupees(b.totalPaise)],
        ['In bank', rupees(b.inBankPaise)],
        ['Online payments clearing', rupees(b.clearingPaise)],
        ['Cash', rupees(b.cashPaise)],
        ['Cheques to deposit', rupees(b.chequesPaise)],
      ],
      table: b.funds.length
        ? { head: ['Fund', 'Balance'], rows: b.funds.map(f => [f.name, rupees(f.balancePaise)]), right: [1] }
        : undefined,
      note: 'Live balance when the pack was generated (module 13).',
    };
  },
  async collection(p) {
    const o = { deadlineMs: p.deadlineMs };
    const s = await read(() => readers().billingReports.summary(p.societyId, p.month, o), p.deadlineMs);
    const r = await read(() => readers().paymentsReports.summary(p.societyId, p.from, p.to, o), p.deadlineMs);
    return {
      lines: [
        ['Billed for the month', rupees(s.billedPaise)],
        ['Collected against those bills', rupees(s.collectedPaise)],
        ['Collection efficiency', pct(s.efficiencyPct)],
        ['Received in the month', rupees(n(r.receivedPaise))],
        ['Outstanding (all open bills)', rupees(s.outstandingPaise)],
        ['Flats overdue', count(s.overdueFlats)],
      ],
    };
  },
  async ageing(p) {
    const a = await read(
      () =>
        readers().billingReports.ageingByUnit(
          p.societyId,
          p.to,
          { page: 1, limit: 1, sortDir: 'asc', sortBy: 'unitLabel' },
          { deadlineMs: p.deadlineMs },
        ),
      p.deadlineMs,
    );
    const t = a.totals;
    return {
      lines: [
        ['Not yet due', rupees(t.notDuePaise)],
        ['1 to 30 days', rupees(t.d1_30Paise)],
        ['31 to 60 days', rupees(t.d31_60Paise)],
        ['61 to 90 days', rupees(t.d61_90Paise)],
        ['Over 90 days', rupees(t.d91PlusPaise)],
        ['Total outstanding', rupees(t.totalPaise)],
        ['Flats with dues', count(a.total)],
      ],
      note: `As of ${p.to}.`,
    };
  },
  async defaulters_top10(p) {
    const d = await read(
      () =>
        readers().billingReports.defaulters(
          p.societyId,
          {
            page: 1,
            limit: 10,
            sortDir: 'desc',
            sortBy: 'overduePaise',
            minDaysOverdue: 1,
            minAmountPaise: 1,
          },
          { deadlineMs: p.deadlineMs },
        ),
      p.deadlineMs,
    );
    return {
      table: {
        head: ['Flat', 'Owner', 'Overdue', 'Days'],
        rows: d.rows.map(r => [r.unitLabel, r.ownerName, rupees(r.overduePaise), String(r.daysOverdue)]),
        right: [2, 3],
      },
      lines: [
        ['Flats overdue', count(d.totals.flats)],
        ['Total overdue', rupees(d.totals.overduePaise)],
      ],
    };
  },
  async expense_by_head(p) {
    const x = await read(
      () =>
        readers().expenseReports.byHead(
          p.societyId,
          { from: p.from, to: p.to, page: 1, limit: 10, sortBy: 'amountPaise', sortDir: 'desc' },
          { deadlineMs: p.deadlineMs },
        ),
      p.deadlineMs,
    );
    return {
      table: {
        head: ['Head', 'Expenses', 'Amount'],
        rows: x.rows.map(r => [`${r.code} ${r.head}`, String(r.count), rupees(r.amountPaise)]),
        right: [1, 2],
      },
      lines: [['Total expenses', `${rupees(x.totals.amountPaise)} (${x.totals.count})`]],
    };
  },
  async helpdesk(p) {
    const s = await read(() => readers().helpdeskReports.summary(p.societyId, p.from, p.to), p.deadlineMs);
    return {
      lines: [
        ['Issues raised', count(s.created)],
        ['Issues resolved', count(s.resolved)],
        ['Open now', count(s.open)],
        ['Open past SLA', count(s.breachedOpen)],
        ['Response within SLA', pct(s.responseMetPct)],
        ['Resolution within SLA', pct(s.resolutionMetPct)],
      ],
    };
  },
  async visitors(p) {
    const days = await read(() => readers().gateStats.daily(p.societyId, p.from, p.to), p.deadlineMs);
    const total = (k: 'entries' | 'deliveries' | 'sos' | 'incidents') =>
      days.reduce((a, d) => a + n(d[k]), 0);
    return {
      lines: [
        ['Visitor entries', String(total('entries'))],
        ['Deliveries', String(total('deliveries'))],
        ['SOS alerts', String(total('sos'))],
        ['Incidents', String(total('incidents'))],
      ],
    };
  },
  async compliance(p) {
    const c = await read(
      () => readers().complianceReports.expiringCount(p.societyId, LIMITS.dueSoonDays),
      p.deadlineMs,
    );
    return {
      lines: [
        ['Due within 30 days', count(c.expiring)],
        ['Overdue', count(c.overdue)],
      ],
    };
  },
};

// ------------------------------------------------------------------ PDF layout
const LEFT = 48;
const RIGHT = 547;
const BOTTOM = PAGE_H - 56;

class Writer {
  readonly doc = new PdfDoc();
  y = 56;
  ensure(h: number) {
    if (this.y + h > BOTTOM) {
      this.doc.addPage();
      this.y = 56;
    }
  }
  heading(s: string) {
    this.ensure(40);
    this.y += 14;
    this.doc.text(LEFT, this.y, s, { size: 13, bold: true });
    this.y += 6;
    this.doc.line(LEFT, this.y, RIGHT, this.y);
    this.y += 14;
  }
  line(label: string, value: string) {
    this.ensure(14);
    this.doc.text(LEFT, this.y, label, { size: 10, maxWidth: 300 });
    this.doc.text(RIGHT, this.y, value, { size: 10, align: 'right' });
    this.y += 14;
  }
  note(s: string) {
    this.ensure(14);
    this.doc.text(LEFT, this.y, s, { size: 8 });
    this.y += 12;
  }
  table(t: NonNullable<Block['table']>) {
    const cols = t.head.length;
    const w = (RIGHT - LEFT) / cols;
    const row = (cells: string[], bold: boolean) => {
      this.ensure(14);
      cells.forEach((c, i) => {
        const right = t.right?.includes(i);
        this.doc.text(right ? LEFT + w * (i + 1) - 4 : LEFT + w * i, this.y, c, {
          size: 9,
          bold,
          align: right ? 'right' : 'left',
          maxWidth: w - 8,
        });
      });
      this.y += 13;
    };
    row(t.head, true);
    if (!t.rows.length) row(['None', ...Array(cols - 1).fill('')], false);
    for (const r of t.rows) row(r, false);
    this.y += 4;
  }
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
export const monthLabel = (month: string) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

/**
 * The `renderCommitteePack` seam. `month` is `YYYY-MM`, not in the future; `sections` in any order (printed in `PACK_SECTIONS` order).
 * `ctx.permissions` must hold the requester's permissions (the export job re-reads them, 6.2).
 */
export async function renderCommitteePack(
  ctx: Ctx,
  societyId: number,
  input: { month: string; sections: PackSection[]; format: ExportFormat },
): Promise<{ content: Buffer; failedSections: PackSection[] }> {
  if (input.format !== 'PDF')
    throw new AppError(422, ERR.formatNotSupported, 'The committee pack is a PDF only', [
      { field: 'format', message: 'Use PDF' },
    ]);
  const society = await Society.findByPk(societyId, { attributes: ['id', 'name', 'timezone'] });
  const today = societyToday((society?.timezone as string | undefined) || 'Asia/Kolkata', now());
  if (!/^\d{4}-\d{2}$/.test(input.month) || input.month > today.slice(0, 7))
    throw new AppError(422, ERR.validation, 'The month must not be in the future', [
      { field: 'month', message: 'Pick this month or an earlier one' },
    ]);
  const range = monthRange(input.month);
  const period: Period = {
    societyId,
    month: input.month,
    from: range.from,
    to: range.to < today ? range.to : today,
    deadlineMs: readOpts('job').deadlineMs,
  };
  const ent = await getEntitlements(societyId);
  const wanted = new Set(input.sections.length ? input.sections : PACK_SECTIONS);
  const allowed = PACK_SECTIONS.filter(s => {
    if (!wanted.has(s)) return false;
    const g = sectionGate(s);
    return (
      g.requires.every(p => ctx.permissions?.has(p)) && g.features.every(f => featureAllowed(ent, f, 'write'))
    );
  });

  const w = new Writer();
  w.doc.text(LEFT, w.y, `Monthly committee pack - ${monthLabel(input.month)}`, { size: 16, bold: true });
  w.y += 18;
  w.doc.text(LEFT, w.y, String(society?.name ?? ''), { size: 11 });
  w.y += 14;
  // society time, like every module 24 "as of" line (LOW #17: was UTC)
  const tz = (society?.timezone as string | undefined) || 'Asia/Kolkata';
  w.note(`Period ${period.from} to ${period.to}. Generated ${localStamp(now(), tz)} (${tz}).`);
  const failedSections: PackSection[] = [];
  for (const s of allowed) {
    w.heading(SECTION_TITLE[s]);
    let block: Block;
    try {
      block = await SECTION_READ[s](period);
    } catch (err) {
      logger.warn({ err, societyId, section: s }, 'committee pack section unavailable');
      failedSections.push(s);
      w.line(DATA_UNAVAILABLE, '');
      continue;
    }
    for (const [label, value] of block.lines ?? []) w.line(label, value);
    if (block.table) {
      w.y += 4;
      w.table(block.table);
    }
    if (block.note) w.note(block.note);
  }
  if (!allowed.length) w.line('No section is available for this plan and role.', '');
  return { content: w.doc.build(`Committee pack ${input.month}`), failedSections };
}

// Domain read: the recurring view (#15). Nothing here is stored — a merchant
// is recurring because the user flagged its category, and every number below
// is derived from `entries` on each render (docs/adr/0006-*).
//
// Two rules carried over from the rest of the app, both easy to get wrong in
// a new aggregate:
//   * `countsAsFlow` decides what belongs in a total (flows.ts).
//   * An entry with no locked FX rate is skipped, never valued at 1:1
//     (dashboard.ts, money-and-currency.md §4).
import Decimal from "decimal.js";
import { inArray, max } from "drizzle-orm";
import { withUser } from "@/db/client";
import { categories, entries, merchants } from "@/db/schema";
import { abs, add, divide, multiply, type Money } from "@/lib/money";
import { normalizeDescription } from "@/lib/categorization/normalize";
import { matchCatalog, merchantIdentity } from "@/lib/merchants/catalog";
import {
  CADENCE_MONTHS,
  HIDE_STOPPED_AFTER_DAYS,
  asSettableCadence,
  daysSinceLast,
  deriveCadence,
  isStopped,
  poolPayees,
  pooledCadence,
  type Cadence,
} from "@/lib/recurring/cadence";
import type { Session } from "@/lib/auth/session-store";
import { decText } from "./fields";
import { countsAsFlow, loadTransferCategoryIds } from "./flows";

// The range vocabulary lives in `lib` so client components can import it
// without pulling `pg` into the browser bundle (see its header).
import { RANGE_LABELS, RANGE_MONTHS, type RecurringRange } from "@/lib/recurring/range";

export type { RecurringRange };

/** Formatted server-side with an explicit locale, as transactions.ts does. */
const DATE_LABEL = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" });
const MONTH_LABEL = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric" });

export interface RecurringPayment {
  date: string;
  dateLabel: string;
  /** Positive magnitude — the section says whether it was earned or spent. */
  amount: Money;
}

export interface RecurringRow {
  /** Stable within a render; the merchant row's id when one exists. */
  id: string;
  merchantId: string | null;
  /** The payee's match text — what a cadence override is keyed by, since a
   * row may predate its merchant row (docs/adr/0005-*). When catalog patterns
   * collapse several texts into one merchant, this is the most recent text. */
  matchText: string;
  merchantName: string;
  /** Origin-local path or null — never external (docs/adr/0007-*). */
  logoUrl: string | null;
  /** Tints the monogram when there is no logo. */
  brandColor: string | null;
  cadence: Cadence;
  /** True when the user set the cadence by hand rather than the dates implying it. */
  cadenceIsOverride: boolean;
  /** What they pay now. */
  latest: Money;
  /** Mean of the last three payments — or of however many exist below three. */
  averageOfLast3: Money;
  /** What this payee costs per month: `averageOfLast3` divided by the number
   * of months one payment covers. Equal to `averageOfLast3` for a monthly
   * payee; a twelfth of it for an annual one. This is the figure a budget is
   * built from, and the only one that can be summed across cadences. */
  monthlyAverage: Money;
  /** True when the cadence is `irregular`/`unknown`, so `monthlyAverage` had
   * to be derived from the span of the payments rather than from a period.
   * Display it hedged. */
  monthlyAverageIsEstimate: boolean;
  paymentCount: number;
  /** No payment for longer than the cadence allows (`isStopped`). Shown
   * dimmed and left out of every per-month figure; hidden altogether once the
   * last payment is `HIDE_STOPPED_AFTER_DAYS` old. */
  stopped: boolean;
  /** "1 Aug 2026" — the last payment, pre-formatted. */
  lastPaidLabel: string;
  /** The pool this payee belongs to, when it is one of several payees read as
   * one bill (`RecurringPool`); null otherwise. */
  poolId: string | null;
  firstSeen: string;
  /** "since Aug 2025", pre-formatted. */
  firstSeenLabel: string;
  /** Every payment, oldest first. The graph's own control counts payments, not months. */
  payments: RecurringPayment[];
}

/**
 * Several payees of one category read as one bill: the same need paid from
 * different places (`pooledCadence`). Its figures come from the merged
 * payments, so two sources of one monthly purchase cost one purchase a month,
 * not two.
 */
export interface RecurringPool {
  id: string;
  cadence: Cadence;
  /** Mean of the last three merged payments. */
  averageOfLast3: Money;
  monthlyAverage: Money;
  paymentCount: number;
  /** The merged series has gone quiet — excluded from per-month figures. */
  stopped: boolean;
  /** Member rows, newest payment first. */
  rowIds: string[];
}

export interface RecurringGroup {
  categoryId: string;
  categoryName: string;
  /** Sum of this category's qualifying entries **within the selected range**. */
  total: Money;
  /** Sum of the rows' `monthlyAverage`. Unlike `total` it does not move when
   * the range control does, which is what makes it the number to budget
   * against: a six-month range showed a monthly ₪613 subscription as ₪3,679
   * and there was no way to tell the two apart. */
  monthlyAverage: Money;
  /** True when any row's monthly figure is an estimate. */
  monthlyAverageIsEstimate: boolean;
  /** Pool members sit next to each other, in `pools[].rowIds` order. */
  rows: RecurringRow[];
  /** Only pools of two or more payees; every other row stands alone. */
  pools: RecurringPool[];
}

/** A section's numbers rolled up across every category in it (#98). */
export interface RecurringSummary {
  /** Sum of each category's `monthlyAverage` — what the whole section costs or
   * earns per month. Like the per-category figure it does not move with the
   * range control, and it is the one total that survives mixing cadences. */
  monthlyAverage: Money;
  /** True when any category's monthly figure is an estimate. */
  monthlyAverageIsEstimate: boolean;
  /** Sum of each category's range total. */
  total: Money;
}

export interface RecurringView {
  baseCurrency: string;
  range: RecurringRange;
  rangeLabel: string;
  /** Kept apart on purpose: a combined total of the two is meaningless. */
  income: RecurringGroup[];
  expenses: RecurringGroup[];
  /** The `income` / `expenses` groups rolled up. Income and expenses are never
   * summed together, for the same reason the groups aren't. */
  incomeSummary: RecurringSummary;
  expensesSummary: RecurringSummary;
}

/** First day of the range, or null for "all". */
function rangeStart(range: RecurringRange, today: string): string | null {
  if (range === "all") return null;
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - RANGE_MONTHS[range]);
  return d.toISOString().slice(0, 10);
}

interface Payment {
  date: string;
  /** Signed reporting amount. */
  amount: Money;
}

interface Bucket {
  identity: string;
  matchText: string;
  payments: Payment[];
  /** The category of the most recent payment — where the row files. */
  categoryId: string;
  latestDate: string;
}

export async function getRecurringView(
  session: Session,
  opts: { range: RecurringRange } = { range: "6m" },
): Promise<RecurringView> {
  const { userId, dataKey, baseCurrency } = session;
  const today = new Date().toISOString().slice(0, 10);
  const start = rangeStart(opts.range, today);

  return withUser(userId, async (tx) => {
    const catRows = await tx
      .select({
        id: categories.id,
        name: categories.name,
        parentId: categories.parentId,
        classification: categories.classification,
        isRecurring: categories.isRecurring,
      })
      .from(categories);

    // A flag on a parent covers its children, matching how a parent already
    // filters entries (transactions.ts).
    const flagged = new Set(catRows.filter((c) => c.isRecurring).map((c) => c.id));
    const recurring = catRows.filter(
      (c) => flagged.has(c.id) || (c.parentId !== null && flagged.has(c.parentId)),
    );
    const zero = (): Money => ({ amount: "0", currency: baseCurrency });
    const emptySummary = (): RecurringSummary => ({
      monthlyAverage: zero(),
      monthlyAverageIsEstimate: false,
      total: zero(),
    });
    if (recurring.length === 0) {
      return { baseCurrency, range: opts.range, rangeLabel: RANGE_LABELS[opts.range], income: [], expenses: [], incomeSummary: emptySummary(), expensesSummary: emptySummary() }; // prettier-ignore
    }

    const recurringIds = recurring.map((c) => c.id);
    // "Stopped" is judged against how far the data runs, not the wall clock:
    // a user who hasn't synced for months has not cancelled everything. Capped
    // at today so a future-dated entry can't make every payee look current.
    const [{ latest }] = await tx.select({ latest: max(entries.date) }).from(entries);
    const asOf = latest !== null && latest < today ? latest : today;
    const transferCategoryIds = await loadTransferCategoryIds(tx);

    // All history, not just the range: a row's headline, cadence and payment
    // count are statements about the whole series (docs/adr/0006-*).
    const entryRows = await tx
      .select()
      .from(entries)
      .where(inArray(entries.categoryId, recurringIds));

    const buckets = new Map<string, Bucket>();
    const totals = new Map<string, Money>();

    for (const e of entryRows) {
      if (!countsAsFlow(e, transferCategoryIds)) continue;
      if (e.fxStatus === "pending" || !e.fxRate) continue; // never fake a rate
      const description = decText(dataKey, e.descriptionCt, e.id, "description_ct", e.version);
      const entered = decText(dataKey, e.enteredAmountCt, e.id, "entered_amount_ct", e.version);
      if (description === null || entered === null) continue;

      const reporting: Money = {
        amount: multiply({ amount: entered, currency: e.enteredCurrency }, e.fxRate).amount,
        currency: e.reportingCurrency,
      };

      // Category totals follow the range; everything else does not.
      if (start === null || e.date >= start) {
        const key = e.categoryId as string;
        const magnitude = abs(reporting);
        totals.set(key, totals.get(key) ? add(totals.get(key) as Money, magnitude) : magnitude);
      }

      const matchText = normalizeDescription(description);
      if (matchText === "") continue;
      const identity = merchantIdentity(matchText);

      const bucket = buckets.get(identity) ?? {
        identity,
        matchText,
        payments: [],
        categoryId: e.categoryId as string,
        latestDate: e.date,
      };
      bucket.payments.push({ date: e.date, amount: reporting });
      if (e.date >= bucket.latestDate) {
        bucket.latestDate = e.date;
        bucket.matchText = matchText;
        bucket.categoryId = e.categoryId as string;
      }
      buckets.set(identity, bucket);
    }

    // Merchant rows supply the display name, the icon and the cadence
    // override — presentation, not identity. Decrypted once and indexed by
    // the same identity the buckets use.
    const merchantRows = await tx.select().from(merchants);
    const merchantByIdentity = new Map<string, (typeof merchantRows)[number]>();
    for (const m of merchantRows) {
      const mt = decText(dataKey, m.matchTextCt, m.id, "match_text_ct", m.version);
      if (mt === null) continue;
      merchantByIdentity.set(merchantIdentity(mt), m);
    }

    const rowsByCategory = new Map<string, RecurringRow[]>();
    for (const bucket of buckets.values()) {
      const row = toRow(bucket, dataKey, merchantByIdentity.get(bucket.identity), asOf);
      if (
        row.stopped &&
        daysSinceLast([row.payments.at(-1)!.date], asOf) > HIDE_STOPPED_AFTER_DAYS
      ) {
        continue;
      }
      const list = rowsByCategory.get(bucket.categoryId) ?? [];
      list.push(row);
      rowsByCategory.set(bucket.categoryId, list);
    }

    const groups = (classification: "income" | "expense"): RecurringGroup[] =>
      recurring
        .filter((c) => c.classification === classification)
        .map((c) => {
          const { rows, pools } = poolRows(rowsByCategory.get(c.id) ?? [], asOf);
          // A pool stands in for its members; a stopped payee costs nothing a month.
          const pooled = new Set(pools.flatMap((p) => p.rowIds));
          const units = [
            ...pools.map((p) => ({ ...p, monthlyAverageIsEstimate: false })),
            ...rows.filter((r) => !pooled.has(r.id)),
          ].filter((u) => !u.stopped);
          return {
            categoryId: c.id,
            categoryName: c.name,
            total: totals.get(c.id) ?? { amount: "0", currency: baseCurrency },
            monthlyAverage: units.reduce((acc, u) => add(acc, u.monthlyAverage), zero()),
            monthlyAverageIsEstimate: units.some((u) => u.monthlyAverageIsEstimate),
            rows,
            pools,
          };
        })
        // A category whose payees are all hidden (stopped, `HIDE_STOPPED_AFTER_DAYS`
        // ago) stays while it has money in the range — hiding a payee must
        // not erase what was actually spent from the section total.
        .filter((g) => g.rows.length > 0 || !new Decimal(g.total.amount).isZero());

    const summarize = (gs: RecurringGroup[]): RecurringSummary => ({
      monthlyAverage: gs.reduce((acc, g) => add(acc, g.monthlyAverage), zero()),
      monthlyAverageIsEstimate: gs.some((g) => g.monthlyAverageIsEstimate),
      total: gs.reduce((acc, g) => add(acc, g.total), zero()),
    });

    const income = groups("income");
    const expenses = groups("expense");

    return {
      baseCurrency,
      range: opts.range,
      rangeLabel: RANGE_LABELS[opts.range],
      income,
      expenses,
      incomeSummary: summarize(income),
      expensesSummary: summarize(expenses),
    };
  });
}

/**
 * A monthly figure for a payee whose cadence has no period — everything paid
 * so far, spread across the calendar months it was paid over.
 *
 * Deliberately counts calendar months rather than day-spans: two payments on
 * the 1st of January and the 1st of March cover three months of the user's
 * life, not two, and a budget is kept in calendar months. A single payment
 * spreads over one month, which overstates a rare charge — that is why the
 * caller flags this branch as an estimate rather than presenting it flat.
 *
 * `payments` must be sorted oldest-first and non-empty; `toRow` guarantees both.
 */
function spreadOverObservedMonths(payments: RecurringPayment[]): Money {
  const first = payments[0].date;
  const last = payments[payments.length - 1].date;
  const months =
    (Number(last.slice(0, 4)) - Number(first.slice(0, 4))) * 12 +
    (Number(last.slice(5, 7)) - Number(first.slice(5, 7))) +
    1;
  const total = payments.reduce((acc, p) => add(acc, p.amount), {
    amount: "0",
    currency: payments[0].amount.currency,
  } as Money);
  return divide(total, String(months));
}

/** Biggest first, name as the tie-break. Compared through decimal.js — a JS
 * number is never allowed to touch a money value, not even to sort it. */
function bySize(a: RecurringRow, b: RecurringRow): number {
  const size = new Decimal(b.latest.amount).comparedTo(new Decimal(a.latest.amount));
  return size !== 0 ? size : a.merchantName.localeCompare(b.merchantName);
}

/**
 * Reads which of a category's payees are one bill paid from several places
 * (`poolPayees`), and orders the rows: live before stopped, biggest first,
 * each pool's members kept together, newest payment first. A payee whose
 * cadence the user set by hand is left out — the override is a statement about
 * that payee alone.
 */
function poolRows(
  rows: RecurringRow[],
  asOf: string,
): { rows: RecurringRow[]; pools: RecurringPool[] } {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const groups = poolPayees(
    rows
      .filter((r) => !r.cadenceIsOverride)
      .map((r) => ({ id: r.id, dates: r.payments.map((p) => p.date) })),
  ).filter((ids) => ids.length > 1);

  const pools: RecurringPool[] = groups.map((ids) => {
    const members = ids
      .map((id) => byId.get(id)!)
      .sort((a, b) => b.payments.at(-1)!.date.localeCompare(a.payments.at(-1)!.date));
    const payments = members
      .flatMap((r) => r.payments)
      .sort((a, b) => a.date.localeCompare(b.date));
    const dates = payments.map((p) => p.date);
    const cadence = pooledCadence(dates)!; // poolPayees only groups on a cadence
    const lastThree = payments.slice(-3);
    const averageOfLast3 = divide(
      lastThree.reduce((acc, p) => add(acc, p.amount), {
        amount: "0",
        currency: lastThree[0].amount.currency,
      } as Money),
      String(lastThree.length),
    );
    const id = `pool:${members[0].id}`;
    for (const m of members) m.poolId = id;
    return {
      id,
      cadence,
      averageOfLast3,
      monthlyAverage: divide(averageOfLast3, String(CADENCE_MONTHS[cadence])),
      paymentCount: payments.length,
      stopped: isStopped(cadence, dates, asOf),
      rowIds: members.map((m) => m.id),
    };
  });

  // Order the units (pools and lone rows), then spell the pools out.
  type Unit = { stopped: boolean; lead: RecurringRow; members: RecurringRow[] };
  const units: Unit[] = [
    ...pools.map((p) => {
      const members = p.rowIds.map((id) => byId.get(id)!);
      return { stopped: p.stopped, lead: [...members].sort(bySize)[0], members };
    }),
    ...rows.filter((r) => r.poolId === null).map((r) => ({ stopped: r.stopped, lead: r, members: [r] })), // prettier-ignore
  ];
  units.sort((a, b) => Number(a.stopped) - Number(b.stopped) || bySize(a.lead, b.lead));
  return { rows: units.flatMap((u) => u.members), pools };
}

function toRow(
  bucket: Bucket,
  dataKey: Uint8Array,
  merchant: { id: string; nameCt: Buffer; logoUrl: string | null; source: string | null; cadenceOverride: string | null; version: number } | undefined, // prettier-ignore
  asOf: string,
): RecurringRow {
  const payments = [...bucket.payments].sort((a, b) => a.date.localeCompare(b.date));
  const magnitudes: RecurringPayment[] = payments.map((p) => ({
    date: p.date,
    dateLabel: DATE_LABEL.format(new Date(p.date)),
    amount: abs(p.amount),
  }));

  const lastThree = magnitudes.slice(-3);
  const sum = lastThree.reduce((acc, p) => add(acc, p.amount), {
    amount: "0",
    currency: lastThree[0].amount.currency,
  } as Money);

  const catalog = matchCatalog(bucket.matchText);
  // A catalog or match-text row has no human-curated presentation to protect:
  // use the current catalog so newly recognized merchants and replaced assets
  // take effect without rewriting encrypted rows. External/user names keep
  // precedence when that layer arrives (ADR 0005).
  const catalogOwnsPresentation =
    catalog !== null &&
    (merchant === undefined || merchant.source === "catalog" || merchant.source === "match_text");
  const storedName =
    merchant && decText(dataKey, merchant.nameCt, merchant.id, "name_ct", merchant.version);
  const override = asSettableCadence(merchant?.cadenceOverride ?? null);
  const firstSeen = magnitudes[0].date;
  const cadence = override ?? deriveCadence(magnitudes.map((p) => p.date));
  const averageOfLast3 = divide(sum, String(lastThree.length));
  const period = cadence === "irregular" || cadence === "unknown" ? null : CADENCE_MONTHS[cadence];

  return {
    id: merchant?.id ?? bucket.identity,
    merchantId: merchant?.id ?? null,
    matchText: bucket.matchText,
    merchantName: catalogOwnsPresentation
      ? catalog.name
      : storedName || catalog?.name || bucket.matchText,
    logoUrl: catalogOwnsPresentation
      ? catalog.logoPath
      : (merchant?.logoUrl ?? catalog?.logoPath ?? null),
    brandColor: catalog?.brandColor ?? null,
    cadence,
    cadenceIsOverride: override != null,
    latest: magnitudes[magnitudes.length - 1].amount,
    averageOfLast3,
    monthlyAverage:
      period === null
        ? spreadOverObservedMonths(magnitudes)
        : divide(averageOfLast3, String(period)),
    monthlyAverageIsEstimate: period === null,
    paymentCount: magnitudes.length,
    stopped: isStopped(
      cadence,
      magnitudes.map((p) => p.date),
      asOf,
    ),
    lastPaidLabel: magnitudes[magnitudes.length - 1].dateLabel,
    poolId: null,
    firstSeen,
    firstSeenLabel: `since ${MONTH_LABEL.format(new Date(firstSeen))}`,
    payments: magnitudes,
  };
}

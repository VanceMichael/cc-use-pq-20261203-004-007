import type { Catalog } from "../offer/catalog.js";
import type { QuoteBook } from "../offer/quotes.js";
import type { OrderBook } from "../intake/orders.js";
import type { Calendar } from "../dispatch/calendar.js";
import type { Warehouse } from "../dispatch/materials.js";
import type { EvidenceBook } from "../field/evidence.js";
import type { FieldBook } from "../field/work.js";
import type { InvoiceBook } from "../settlement/invoice.js";
import type { ClaimBook } from "../aftercare/claims.js";

export interface State {
  catalog: Catalog;
  orders: OrderBook;
  quotes: QuoteBook;
  calendar: Calendar;
  warehouse: Warehouse;
  evidence: EvidenceBook;
  field: FieldBook;
  invoices: InvoiceBook;
  claims: ClaimBook;
}

export function emptyState(): State {
  return {
    catalog: {},
    orders: {},
    quotes: {},
    calendar: { shifts: {}, visits: {} },
    warehouse: { counts: {}, holds: {}, movements: [], issues: [] },
    evidence: {},
    field: { actual: {}, completion: {}, positions: {} },
    invoices: {},
    claims: {},
  };
}

/** 读取持久化 JSON 时补齐后续版本新增的集合，避免旧快照缺少字段。 */
export function hydrateState(raw: unknown): State {
  const s = (raw ?? {}) as Partial<State>;
  return {
    catalog: s.catalog ?? {},
    orders: s.orders ?? {},
    quotes: s.quotes ?? {},
    calendar: s.calendar ?? { shifts: {}, visits: {} },
    warehouse: {
      counts: s.warehouse?.counts ?? {},
      holds: s.warehouse?.holds ?? {},
      movements: s.warehouse?.movements ?? [],
      issues: s.warehouse?.issues ?? [],
    },
    evidence: s.evidence ?? {},
    field: {
      actual: s.field?.actual ?? {},
      completion: s.field?.completion ?? {},
      positions: s.field?.positions ?? {},
    },
    invoices: s.invoices ?? {},
    claims: s.claims ?? {},
  };
}

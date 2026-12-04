import { found, identifier, integer, requireRule, role, text, total } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { Order } from "../intake/orders.js";
import type { Quote } from "../offer/quotes.js";
import type { Completion } from "../field/work.js";

export interface InvoiceLine {
  id: string;
  label: string;
  scope: string;
  /** 所属施工位置编号；整次上门费为 visit */
  position: string;
  positionLabel: string;
  centsPerUnit: number;
  units: number;
  cents: number;
  warrantyDays: number;
  /** 该明细随位置签收出账的时刻，也是质保起算点 */
  billedAt: number;
  travel?: boolean;
}
export interface Payment {
  id: string;
  cents: number;
  channel: "bank" | "counter";
  stamp: Stamp;
}
export interface Credit {
  id: string;
  disputeId: string;
  lineId: string;
  cents: number;
  reason: string;
  stamp: Stamp;
}
export interface Refund {
  id: string;
  cents: number;
  stamp: Stamp;
}
export interface InvoiceSegment {
  kind: "whole" | "position";
  /** whole 段为 "all"；position 段为位置编号 */
  position: string;
  label: string;
  digest: string;
  accepted: Stamp;
  lineIds: string[];
  /** 该段是否承担了整次上门费（仅第一个签收位置为 true） */
  carriedTravel: boolean;
}
export interface Invoice {
  id: string;
  orderId: string;
  quoteId: string;
  completionDigest: string;
  lines: InvoiceLine[];
  segments: InvoiceSegment[];
  billed: Stamp;
  originalCents: number;
  payments: Payment[];
  credits: Credit[];
  refunds: Refund[];
}
export type InvoiceBook = Record<string, Invoice>;

function lineFromPerformed(
  quote: Quote, performed: Completion["lines"][number], billedAt: number,
): InvoiceLine {
  const quoted = found(quote.lines.find(line => line.id === performed.lineId), "结算明细");
  const price = quoted.price;
  const position = quote.positions.find(item => item.id === quoted.position);
  return {
    id: performed.lineId,
    label: price.label,
    scope: quoted.scope,
    position: quoted.position,
    positionLabel: position?.label ?? quoted.scope,
    centsPerUnit: price.cents,
    units: performed.quantity,
    cents: total([price.cents * performed.quantity]),
    warrantyDays: price.warrantyDays,
    billedAt,
    travel: price.kind === "travel",
  };
}

export function issueInvoice(
  book: InvoiceBook, order: Order, quote: Quote, completion: Completion, stamp: Stamp,
): Invoice {
  const id = order.id;
  requireRule(!book[id], "INVOICE_EXISTS", "工单已出账");
  requireRule(quote.orderId === order.id && completion.quoteId === quote.id &&
    completion.visitId === order.liveVisit && completion.accepted,
    "INVOICE_SOURCE", "确认报价和完工记录不配套");
  const lines: InvoiceLine[] = [];
  for (const performed of completion.lines) {
    const quoted = found(quote.lines.find(line => line.id === performed.lineId), "结算明细");
    if (!performed.quantity) {
      continue;
    }
    lines.push(lineFromPerformed(quote, performed, stamp.at));
  }
  const invoice: Invoice = {
    id, orderId: order.id, quoteId: quote.id, completionDigest: completion.digest, lines,
    segments: [{
      kind: "whole", position: "all", label: "整单确认", digest: completion.digest,
      accepted: stamp, lineIds: lines.map(line => line.id),
      carriedTravel: lines.some(line => line.travel),
    }],
    billed: stamp, originalCents: total(lines.map(line => line.cents)),
    credits: [], payments: [], refunds: [],
  };
  book[id] = invoice;
  return invoice;
}

export interface PositionSegmentInput {
  position: string;
  label: string;
  digest: string;
  stamp: Stamp;
  carryTravel: boolean;
}

/**
 * 按位置签收时把该位置的实际明细追加到同一张工单账单。
 * 账单在第一个位置签收时即建立，已签位置立刻进入应收与质保；
 * 每个报价明细只允许出账一次，上门费只随第一个签收位置出账。
 */
export function appendPositionSegment(
  book: InvoiceBook, order: Order, quote: Quote, completion: Completion, segment: PositionSegmentInput,
): { invoice: Invoice; added: InvoiceLine[] } {
  let invoice = book[order.id];
  if (!invoice) {
    invoice = {
      id: order.id, orderId: order.id, quoteId: quote.id, completionDigest: segment.digest,
      lines: [], segments: [], billed: segment.stamp, originalCents: 0,
      credits: [], payments: [], refunds: [],
    };
    book[order.id] = invoice;
  }
  requireRule(invoice.quoteId === quote.id, "INVOICE_SOURCE", "账单与确认报价不配套");
  const ownLineIds = new Set(
    quote.lines.filter(line => line.position === segment.position && line.price.kind !== "travel").map(line => line.id),
  );
  const travel = quote.lines.find(line => line.price.kind === "travel");
  if (segment.carryTravel && travel) {
    ownLineIds.add(travel.id);
  }
  const added: InvoiceLine[] = [];
  for (const performed of completion.lines) {
    if (!ownLineIds.has(performed.lineId) || !performed.quantity) {
      continue;
    }
    requireRule(!invoice.lines.some(line => line.id === performed.lineId),
      "LINE_BILLED", "明细 " + performed.lineId + " 已出账，不能重复计费");
    const line = lineFromPerformed(quote, performed, segment.stamp.at);
    invoice.lines.push(line);
    added.push(line);
  }
  requireRule(added.length > 0, "SEGMENT_EMPTY", "该位置没有可计费的实际项目");
  invoice.originalCents = total(invoice.lines.map(line => line.cents));
  invoice.completionDigest = segment.digest;
  invoice.segments.push({
    kind: "position", position: segment.position, label: segment.label, digest: segment.digest,
    accepted: segment.stamp, lineIds: added.map(line => line.id),
    carriedTravel: segment.carryTravel && added.some(line => line.travel),
  });
  return { invoice, added };
}

export function lineNet(invoice: Invoice, id: string): number {
  const line = found(invoice.lines.find(entry => entry.id === id), "账单明细");
  return line.cents - total(invoice.credits.filter(credit => credit.lineId === id).map(x => x.cents));
}

export function invoiceBalance(invoice: Invoice, withheldCents = 0) {
  const credits = total(invoice.credits.map(credit => credit.cents));
  const paid = total(invoice.payments.map(payment => payment.cents));
  const refunded = total(invoice.refunds.map(refund => refund.cents));
  const net = invoice.originalCents - credits;
  const cash = paid - refunded;
  const due = Math.max(net - cash, 0);
  return {
    net, credits, paid, refunded, cash, due,
    refundable: Math.max(cash - net, 0),
    collectible: Math.max(due - withheldCents, 0),
    withheld: Math.min(due, withheldCents),
  };
}

function checkReceipt(book: InvoiceBook, idValue: string): string {
  const id = identifier(idValue, "收退款凭单");
  for (const invoice of Object.values(book)) {
    requireRule(!invoice.payments.some(payment => payment.id === id) &&
                !invoice.refunds.some(refund => refund.id === id),
                "RECEIPT_EXISTS", "该收退款凭单已登记");
  }
  return id;
}

export function settlePayment(
  book: InvoiceBook, invoice: Invoice, id: string, cents: number,
  channel: Payment["channel"], withheld: number, stamp: Stamp,
): Payment {
  role(stamp.by, "finance");
  const paymentId = checkReceipt(book, id);
  integer(cents, "收款金额", 1, Number.MAX_SAFE_INTEGER);
  requireRule(channel === "bank" || channel === "counter", "CHANNEL", "收款渠道无效", 400);
  requireRule(cents <= invoiceBalance(invoice, withheld).collectible, "PAYMENT_LIMIT", "收款超过可收金额");
  const entry = { id: paymentId, cents, channel, stamp };
  invoice.payments.push(entry);
  return entry;
}

export function settleRefund(book: InvoiceBook, invoice: Invoice, id: string, cents: number, stamp: Stamp): Refund {
  role(stamp.by, "finance");
  const refundId = checkReceipt(book, id);
  integer(cents, "退款金额", 1, Number.MAX_SAFE_INTEGER);
  requireRule(cents <= invoiceBalance(invoice).refundable, "REFUND_LIMIT", "退款超过已确认的应退金额");
  const entry = { id: refundId, cents, stamp };
  invoice.refunds.push(entry);
  return entry;
}

export function applyCredit(
  invoice: Invoice, caseId: string, lineId: string, cents: number, reason: string, stamp: Stamp,
): Credit {
  role(stamp.by, "reviewer");
  const id = identifier(caseId, "异议编号");
  requireRule(!invoice.credits.some(entry => entry.id === id), "CREDIT_EXISTS", "该异议已冲减");
  integer(cents, "冲减金额", 1, Number.MAX_SAFE_INTEGER);
  requireRule(cents <= lineNet(invoice, lineId), "CREDIT_LIMIT", "冲减不能超过该项目剩余金额");
  const credit = { id, disputeId: caseId, lineId, cents, reason: text(reason, "冲减原因"), stamp };
  invoice.credits.push(credit);
  return credit;
}

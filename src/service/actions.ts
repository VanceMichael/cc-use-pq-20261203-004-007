import { found, identifier, requireRule, text } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Mutation } from "../persistence/database.js";
import { cancelOrder, completeOrder, openOrder, orderAt } from "../intake/orders.js";
import type { RequestInput } from "../intake/orders.js";
import { publishPrices } from "../offer/catalog.js";
import type { PriceInput } from "../offer/catalog.js";
import { acceptedQuote, confirmQuote, declineQuote, issueQuote } from "../offer/quotes.js";
import type { Selection } from "../offer/quotes.js";
import { assigned, beginVisit, cancelVisit, finishVisit, moveVisit, registerShift, scheduleVisit } from "../dispatch/calendar.js";
import type { Shift, Window } from "../dispatch/calendar.js";
import { consumeParts, consumePositionParts, finalizeHold, holdParts, issueMaterial, postMovement, releaseParts } from "../dispatch/materials.js";
import { recordEvidence } from "../field/evidence.js";
import type { EvidenceInput } from "../field/evidence.js";
import { acceptCompletion, confirmable, currentCompletion, disputeCompletion, logWork, sendCompletion } from "../field/work.js";
import type { WorkInput } from "../field/work.js";
import {
  allPositionsAccepted, authorizePositionDecision, checkPositionEvidence,
  ensurePositionState, getPositionState, hasPositionSplit, recordPositionRework,
  acceptPositionState, returnPositionState, requirePosition,
} from "../field/positions.js";
import type { ReworkInput } from "../field/positions.js";
import { appendPositionSegment, issueInvoice, settlePayment, settleRefund } from "../settlement/invoice.js";
import type { Payment } from "../settlement/invoice.js";
import { addClaimNote, assessClaim, openClaim, resolveClaim, withheldTotal } from "../aftercare/claims.js";
import type { ClaimInput } from "../aftercare/claims.js";

interface OrderKey { order: string }
interface VisitKey { visit: string }
interface ClaimKey { claim: string }
interface InvoiceKey { invoice: string }
interface Why { reason: string }
interface Digest { digest: string }

interface PositionChoice { position?: string; positionId?: string; location?: string }

interface MaterialIssueRequest {
  id: string;
  code: string;
  quantity: number;
  position: string;
  sharedWith?: string[];
  note?: string;
}

function chosenPosition(x: PositionChoice): string {
  const value = x.position ?? x.positionId ?? x.location;
  requireRule(typeof value === "string" && value.trim().length > 0, "INPUT", "缺少明确的位置编号", 400);
  return value;
}

export interface ActionInputs {
  "price.publish": { id: string; effectiveAt: number; entries: PriceInput[] };
  "order.open": RequestInput;
  "order.cancel": OrderKey & Why;
  "quote.issue": OrderKey & {
    id: string; validUntil: number;
    positions?: Array<{ id: string; label: string }>;
    selections: Selection[];
  };
  "quote.confirm": OrderKey & Digest & { quote: string };
  "quote.decline": OrderKey & Why & { quote: string };
  "shift.register": Shift;
  "stock.adjust": { area: string; code: string; amount: number; reason: string };
  "visit.schedule": OrderKey & Window & { id: string; shift: string };
  "visit.move": VisitKey & Window & { shift: string };
  "visit.cancel": VisitKey & Why;
  "visit.begin": VisitKey;
  "evidence.record": VisitKey & EvidenceInput;
  "work.log": VisitKey & WorkInput;
  "work.send": VisitKey;
  "work.object": VisitKey & Digest & Why & PositionChoice;
  "work.confirm": VisitKey & Digest & PositionChoice;
  "work.position.confirm": VisitKey & Digest & PositionChoice;
  "work.position.object": VisitKey & Digest & Why & PositionChoice;
  "work.position.rework": VisitKey & ReworkInput & PositionChoice;
  "work.sign": VisitKey & PositionChoice & Digest;
  "work.return": VisitKey & PositionChoice & Digest & Why;
  "work.rework": VisitKey & ReworkInput & PositionChoice;
  "material.issue": VisitKey & MaterialIssueRequest;
  "stock.issue": VisitKey & MaterialIssueRequest;
  "payment.record": InvoiceKey & { id: string; cents: number; channel: Payment["channel"] };
  "refund.record": InvoiceKey & { id: string; cents: number };
  "claim.open": OrderKey & ClaimInput;
  "claim.note": ClaimKey & { note: string; sha256?: string };
  "claim.assess": ClaimKey & { remedy: "none" | "refund" | "revisit"; cents: number; note: string };
  "claim.resolve": ClaimKey & { note: string };
}

type Handlers = {
  [K in keyof ActionInputs]: (s: State, x: ActionInputs[K], at: Stamp) => Mutation<unknown>;
};

function visitContext(state: State, visitId: string) {
  const visit = found(state.calendar.visits[identifier(visitId, "预约号")], "预约");
  const order = orderAt(state.orders, visit.orderId);
  const quote = found(state.quotes[visit.quoteId], "确认报价");
  return { order, visit, quote };
}

function claimContext(state: State, id: string) {
  const claim = found(state.claims[identifier(id, "售后单号")], "售后");
  const order = orderAt(state.orders, claim.orderId);
  const invoice = found(state.invoices[claim.invoiceId], "账单");
  return { claim, order, invoice };
}

function result<T>(subject: string, value: T) {
  return { subject, value };
}

function positionContext(s: State, visitId: string) {
  const visit = found(s.calendar.visits[identifier(visitId, "预约号")], "预约");
  const order = orderAt(s.orders, visit.orderId);
  const quote = found(s.quotes[visit.quoteId], "确认报价");
  return { visit, order, quote };
}

/** 按明确位置签收：该位置明细立即出账、起保、进入应收；全部位置办完再收拢工单。 */
function confirmPosition(
  s: State, visitId: string, positionValue: string, digest: string, stamp: Stamp,
): Mutation<unknown> {
  const { visit, order, quote } = positionContext(s, visitId);
  const completion = authorizePositionDecision(
    order, visit, currentCompletion(s.field, visit.id), digest, stamp.by,
  );
  const position = requirePosition(quote, positionValue);
  const state = ensurePositionState(s.field.positions, visit.id, position);
  acceptPositionState(state, stamp, completion.digest);

  const travelAlreadyBilled = Object.values(s.invoices)
    .some(invoice => invoice.orderId === order.id && invoice.lines.some(line => line.travel));
  const carryTravel = !travelAlreadyBilled && quote.lines.some(line => line.price.kind === "travel");
  const { invoice, added } = appendPositionSegment(s.invoices, order, quote, completion, {
    position: position.id, label: position.label, digest: completion.digest, stamp, carryTravel,
  });
  if (!order.invoice) {
    order.invoice = invoice.id;
  }
  state.invoiceLineIds = added.map(line => line.id);
  state.carriedTravel = carryTravel && added.some(line => line.travel);

  const used = new Map<string, number>();
  for (const line of added) {
    const quotedLine = quote.lines.find(item => item.id === line.id);
    if (quotedLine?.price.kind === "part") {
      used.set(line.id, line.units);
    }
  }
  consumePositionParts(s.warehouse, visit, used, stamp);

  const closed = allPositionsAccepted(s.field.positions, quote, visit.id);
  if (closed) {
    finishVisit(visit, stamp);
    finalizeHold(s.warehouse, visit, stamp);
    completeOrder(order, invoice.id, stamp);
  }
  return result(order.id, {
    position: position.id,
    label: position.label,
    status: "accepted" as const,
    digest: completion.digest,
    invoice: invoice.id,
    segment: invoice.segments.at(-1),
    invoiceLines: added,
    orderOutcome: order.outcome,
    closed,
  });
}

/** 单独退回需要整改的位置：保留原异议与旧摘要，不影响其他已签位置。 */
function returnPosition(
  s: State, visitId: string, positionValue: string, digest: string, reason: string, stamp: Stamp,
): Mutation<unknown> {
  const { visit, order, quote } = positionContext(s, visitId);
  const completion = authorizePositionDecision(
    order, visit, currentCompletion(s.field, visit.id), digest, stamp.by,
  );
  const position = requirePosition(quote, positionValue);
  const state = ensurePositionState(s.field.positions, visit.id, position);
  returnPositionState(state, stamp, completion.digest, reason);
  return result(order.id, {
    position: position.id,
    label: position.label,
    status: "returned" as const,
    digest: completion.digest,
    reason,
    state,
  });
}

/** 技师为被退回位置登记独立整改资料（凭证须挂在该位置的明细下）。 */
function reworkPosition(
  s: State, visitId: string, positionValue: string, input: ReworkInput, stamp: Stamp,
): Mutation<unknown> {
  const { visit, quote } = positionContext(s, visitId);
  assigned(visit, stamp);
  requireRule(visit.status === "onsite", "WORK_STAGE", "到场后才能登记整改资料");
  const position = requirePosition(quote, positionValue);
  const state = found(getPositionState(s.field.positions, visit.id, position.id), "该位置的退回记录");
  requireRule(state.status === "returned", "REWORK_STAGE", "只有被退回的位置才能登记整改资料");
  const lineIds = quote.lines
    .filter(line => line.position === position.id && line.price.kind !== "travel")
    .map(line => line.id);
  checkPositionEvidence(s.evidence, visit.id, lineIds, input.evidenceIds ?? []);
  const rework = recordPositionRework(state, input, stamp);
  return result(visit.orderId, { position: position.id, rework, state });
}

export const handlers: Handlers = {
  "price.publish"(s, x, stamp) {
    return result(x.id, publishPrices(s.catalog, x.id, x.effectiveAt, x.entries, stamp));
  },
  "order.open"(s, x, stamp) {
    return result(x.id, openOrder(s.orders, x, stamp));
  },
  "order.cancel"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    cancelOrder(order, x.reason, stamp);
    return result(order.id, order);
  },
  "quote.issue"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, issueQuote(s.quotes, s.catalog, order, x.id, x.validUntil, x.selections, stamp, x.positions));
  },
  "quote.confirm"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, confirmQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.digest, stamp));
  },
  "quote.decline"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, declineQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.reason, stamp));
  },
  "shift.register"(s, x, stamp) {
    return result(x.id, registerShift(s.calendar, x, stamp));
  },
  "stock.adjust"(s, x, stamp) {
    return result(x.area, postMovement(s.warehouse, x.area, x.code, x.amount, x.reason, stamp));
  },
  "visit.schedule"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    const quote = acceptedQuote(s.quotes, order);
    const visit = scheduleVisit(s.calendar, order, quote, x.id, x.shift, x, stamp);
    holdParts(s.warehouse, order.location.area, visit, quote, stamp);
    return result(order.id, visit);
  },
  "visit.move"(s, x, stamp) {
    const { order, quote, visit } = visitContext(s, x.visit);
    return result(order.id, moveVisit(s.calendar, order, quote, visit, x.shift, x, stamp));
  },
  "visit.cancel"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    cancelVisit(order, visit, text(x.reason, "取消原因"), stamp);
    releaseParts(s.warehouse, visit, stamp);
    return result(order.id, visit);
  },
  "visit.begin"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, beginVisit(visit, stamp));
  },
  "evidence.record"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    const line = found(quote.lines.find(item => item.id === x.lineId), "报价明细");
    const signed = getPositionState(s.field.positions, visit.id, line.position);
    requireRule(!signed || signed.status !== "accepted",
      "POSITION_FROZEN", "已签收位置的凭证已锁定，整改凭证请登记到退回位置");
    return result(order.id, recordEvidence(s.evidence, visit, quote, x, stamp));
  },
  "work.log"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, logWork(s.field, s.evidence, visit, quote, x, stamp));
  },
  "work.send"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, sendCompletion(s.field, visit, quote, stamp));
  },
  "work.object"(s, x, stamp) {
    if (x.position !== undefined || x.positionId !== undefined || x.location !== undefined) {
      return returnPosition(s, x.visit, chosenPosition(x), x.digest, x.reason, stamp);
    }
    const { order, visit } = visitContext(s, x.visit);
    requireRule(!hasPositionSplit(s.field.positions, visit.id),
      "POSITION_SPLIT", "该完工单已按位置处理，请对具体位置发起退回");
    return result(order.id, disputeCompletion(s.field, order, visit, x.digest, x.reason, stamp));
  },
  "work.confirm"(s, x, stamp) {
    if (x.position !== undefined || x.positionId !== undefined || x.location !== undefined) {
      return confirmPosition(s, x.visit, chosenPosition(x), x.digest, stamp);
    }
    const { order, visit, quote } = visitContext(s, x.visit);
    requireRule(!hasPositionSplit(s.field.positions, visit.id),
      "POSITION_SPLIT", "该完工单已按位置签收，请逐位置确认，不能整单覆盖");
    const completion = confirmable(s.field, order, visit, x.digest, stamp);
    acceptCompletion(completion, stamp);
    const invoice = issueInvoice(s.invoices, order, quote, completion, stamp);
    const used = new Map<string, number>();
    for (const line of quote.lines.filter(item => item.price.kind === "part")) {
      const actual = found(completion.lines.find(item => item.lineId === line.id), "材料施工记录");
      used.set(line.price.code, actual.quantity);
    }
    finishVisit(visit, stamp);
    consumeParts(s.warehouse, visit, used, stamp);
    completeOrder(order, invoice.id, stamp);
    return result(order.id, invoice);
  },
  "work.position.confirm"(s, x, stamp) {
    return confirmPosition(s, x.visit, chosenPosition(x), x.digest, stamp);
  },
  "work.position.object"(s, x, stamp) {
    return returnPosition(s, x.visit, chosenPosition(x), x.digest, x.reason, stamp);
  },
  "work.position.rework"(s, x, stamp) {
    return reworkPosition(s, x.visit, chosenPosition(x), x, stamp);
  },
  "work.sign"(s, x, stamp) {
    return confirmPosition(s, x.visit, chosenPosition(x), x.digest, stamp);
  },
  "work.return"(s, x, stamp) {
    return returnPosition(s, x.visit, chosenPosition(x), x.digest, x.reason, stamp);
  },
  "work.rework"(s, x, stamp) {
    return reworkPosition(s, x.visit, chosenPosition(x), x, stamp);
  },
  "material.issue"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    requirePosition(quote, x.position);
    const issue = issueMaterial(s.warehouse, { ...x, visit }, stamp);
    return result(order.id, issue);
  },
  "stock.issue"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    requirePosition(quote, x.position);
    const issue = issueMaterial(s.warehouse, { ...x, visit }, stamp);
    return result(order.id, issue);
  },
  "payment.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    const withheld = withheldTotal(s.claims, invoice);
    return result(invoice.orderId, settlePayment(s.invoices, invoice, x.id, x.cents, x.channel, withheld, stamp));
  },
  "refund.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    return result(invoice.orderId, settleRefund(s.invoices, invoice, x.id, x.cents, stamp));
  },
  "claim.open"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    requireRule(order.invoice, "CLAIM_ORDER", "工单尚未出账");
    const invoice = found(s.invoices[order.invoice], "账单");
    return result(order.id, openClaim(s.claims, order, invoice, x, stamp));
  },
  "claim.note"(s, x, stamp) {
    const { order, claim } = claimContext(s, x.claim);
    return result(order.id, addClaimNote(claim, order, x.note, x.sha256, stamp));
  },
  "claim.assess"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, assessClaim(claim, invoice, x.remedy, x.cents, x.note, stamp));
  },
  "claim.resolve"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, resolveClaim(claim, invoice, x.note, stamp));
  },
};

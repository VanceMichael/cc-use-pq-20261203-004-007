import { millis } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Order } from "../intake/orders.js";
import { acceptedQuote } from "../offer/quotes.js";
import { invoiceBalance } from "../settlement/invoice.js";
import { claimsForOrder, withheldTotal } from "../aftercare/claims.js";
import { issuesForVisit } from "../dispatch/materials.js";
import type { PositionState, PositionStatus } from "../field/positions.js";
import type { Evidence } from "../field/evidence.js";

export interface PositionLineView {
  lineId: string;
  label: string;
  kind: string;
  scope: string;
  quotedCentsPerUnit: number;
  quoteQuantity: number;
  warrantyDays: number;
  position: string;
  /** 该位置决定所针对完工单版本中的实际数量 */
  actualQuantity?: number;
  outcome?: string;
  evidenceIds: string[];
  evidence: Evidence[];
  /** 签收段出账信息（仅已签收） */
  billed?: {
    cents: number;
    units: number;
    billedAt: number;
    warrantyUntil: number;
  };
}

export interface PositionView {
  id: string;
  label: string;
  status: PositionStatus;
  digest?: string;
  decisions: PositionState["decisions"];
  reworks: PositionState["reworks"];
  lines: PositionLineView[];
  segment?: {
    digest: string;
    acceptedAt: number;
    lineIds: string[];
    carriedTravel: boolean;
    cents: number;
  } | null;
  latestReturn?: { stamp: number; reason: string; digest: string } | null;
}

export interface PositionBoard {
  orderId: string;
  visitId?: string;
  quoteId: string;
  orderOutcome: Order["outcome"];
  positions: PositionView[];
  travel: {
    lineId: string;
    label: string;
    cents: number;
    billed: boolean;
    billedAt?: number;
    borneByPosition?: string;
    borneByLabel?: string;
    credits: Array<{ id: string; cents: number; reason: string; stamp: number }>;
    claims: Array<{ id: string; kind: string; status: "open" | "resolved"; heldCents: number;
      assessment?: { remedy: string; cents: number; note: string } }>;
  } | null;
  materialIssues: ReturnType<typeof issuesForVisit>;
  invoice: {
    id: string;
    originalCents: number;
    balance: ReturnType<typeof invoiceBalance>;
  } | null;
  claims: ReturnType<typeof claimsForOrder>;
  summary: {
    acceptedPositions: string[];
    pendingPositions: string[];
    reworkPositions: Array<{ position: string; label: string; reason: string; returnedAt: number; reworks: number }>;
    payableLines: Array<{ lineId: string; label: string; position: string; cents: number; billedAt: number }>;
    warranty: Array<{ lineId: string; label: string; position: string; billedAt: number; coveredUntil: number }>;
  };
}

function evidenceOf(state: State, ids: readonly string[]): Evidence[] {
  return ids.map(id => state.evidence[id]).filter((item): item is Evidence => Boolean(item));
}

export function buildPositionBoard(state: State, order: Order): PositionBoard {
  const emptySummary: PositionBoard["summary"] = {
    acceptedPositions: [], pendingPositions: [], reworkPositions: [], payableLines: [], warranty: [],
  };
  if (!order.acceptedQuote || !state.quotes[order.acceptedQuote]?.accepted) {
    return {
      orderId: order.id, quoteId: "", orderOutcome: order.outcome,
      positions: [], travel: null, materialIssues: [], invoice: null,
      claims: claimsForOrder(state.claims, order.id), summary: emptySummary,
    };
  }
  const quote = acceptedQuote(state.quotes, order);
  const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
  const visitId = visit?.id;
  const book = visitId ? state.field.positions[visitId] ?? {} : {};
  const invoice = order.invoice ? state.invoices[order.invoice] : undefined;
  const claims = claimsForOrder(state.claims, order.id);
  const withheld = invoice ? withheldTotal(state.claims, invoice) : 0;

  const positions: PositionView[] = quote.positions.map(position => {
    const st: PositionState | undefined = book[position.id];
    const status: PositionStatus = st?.status ?? "pending";
    const targetDigest = st?.decisions.at(-1)?.digest ?? state.field.completion[visitId ?? ""]?.at(-1)?.digest;
    const snapshot = targetDigest
      ? state.field.completion[visitId ?? ""]?.find(item => item.digest === targetDigest)
        ?? state.field.completion[visitId ?? ""]?.at(-1)
      : state.field.completion[visitId ?? ""]?.at(-1);
    const segment = invoice?.segments.find(seg => seg.kind === "position" && seg.position === position.id);
    const lines: PositionLineView[] = quote.lines
      .filter(line => line.position === position.id && line.price.kind !== "travel")
      .map(line => {
        const performed = snapshot?.lines.find(item => item.lineId === line.id);
        const invoiceLine = invoice?.lines.find(item => item.id === line.id);
        return {
          lineId: line.id,
          label: line.price.label,
          kind: line.price.kind,
          scope: line.scope,
          quotedCentsPerUnit: line.price.cents,
          quoteQuantity: line.quantity,
          warrantyDays: line.price.warrantyDays,
          position: position.id,
          actualQuantity: performed?.quantity,
          outcome: performed?.outcome,
          evidenceIds: performed?.evidenceIds ?? [],
          evidence: evidenceOf(state, performed?.evidenceIds ?? []),
          billed: invoiceLine ? {
            cents: invoiceLine.cents,
            units: invoiceLine.units,
            billedAt: invoiceLine.billedAt,
            warrantyUntil: invoiceLine.billedAt + millis(invoiceLine.warrantyDays),
          } : undefined,
        };
      });
    const lastReturnDecision = [...(st?.decisions ?? [])].reverse().find(item => item.kind === "return");
    return {
      id: position.id,
      label: position.label,
      status,
      digest: st?.digest,
      decisions: st?.decisions ?? [],
      reworks: st?.reworks ?? [],
      lines,
      segment: segment ? {
        digest: segment.digest,
        acceptedAt: segment.accepted.at,
        lineIds: segment.lineIds,
        carriedTravel: segment.carriedTravel,
        cents: invoice!.lines.filter(line => segment.lineIds.includes(line.id))
          .reduce((sum, line) => sum + line.cents, 0),
      } : null,
      latestReturn: lastReturnDecision?.kind === "return"
        ? { stamp: lastReturnDecision.stamp.at, reason: lastReturnDecision.reason ?? "", digest: lastReturnDecision.digest }
        : null,
    };
  });

  const travelQuoteLine = quote.lines.find(line => line.price.kind === "travel");
  let travel: PositionBoard["travel"] = null;
  if (travelQuoteLine) {
    const travelInvoiceLine = invoice?.lines.find(line => line.id === travelQuoteLine.id);
    const borneSegment = invoice?.segments.find(seg => seg.lineIds.includes(travelQuoteLine.id));
    const travelClaims = claims.filter(claim => claim.lineId === travelQuoteLine.id);
    travel = {
      lineId: travelQuoteLine.id,
      label: travelQuoteLine.price.label,
      cents: travelQuoteLine.price.cents * travelQuoteLine.quantity,
      billed: Boolean(travelInvoiceLine),
      billedAt: travelInvoiceLine?.billedAt,
      borneByPosition: borneSegment?.position,
      borneByLabel: borneSegment?.label,
      credits: invoice?.credits
        .filter(credit => credit.lineId === travelQuoteLine.id)
        .map(credit => ({ id: credit.id, cents: credit.cents, reason: credit.reason, stamp: credit.stamp.at })) ?? [],
      claims: travelClaims.map(claim => ({
        id: claim.id,
        kind: claim.kind,
        status: claim.resolved ? "resolved" : "open",
        heldCents: claim.heldCents,
        assessment: claim.assessment ? {
          remedy: claim.assessment.remedy, cents: claim.assessment.cents, note: claim.assessment.note,
        } : undefined,
      })),
    };
  }

  const acceptedPositions = positions.filter(p => p.status === "accepted").map(p => p.id);
  const pendingPositions = positions.filter(p => p.status === "pending").map(p => p.id);
  const reworkPositions = positions
    .filter(p => p.status === "returned" && p.latestReturn)
    .map(p => ({
      position: p.id,
      label: p.label,
      reason: p.latestReturn!.reason,
      returnedAt: p.latestReturn!.stamp,
      reworks: p.reworks.length,
    }));
  const payableLines = (invoice?.lines ?? [])
    .filter(line => line.position !== "visit")
    .map(line => ({ lineId: line.id, label: line.label, position: line.position, cents: line.cents, billedAt: line.billedAt }));
  const warranty = (invoice?.lines ?? [])
    .filter(line => line.warrantyDays > 0)
    .map(line => ({
      lineId: line.id, label: line.label, position: line.position,
      billedAt: line.billedAt, coveredUntil: line.billedAt + millis(line.warrantyDays),
    }));

  return {
    orderId: order.id,
    visitId,
    quoteId: quote.id,
    orderOutcome: order.outcome,
    positions,
    travel,
    materialIssues: visitId ? issuesForVisit(state.warehouse, visitId) : [],
    invoice: invoice ? { id: invoice.id, originalCents: invoice.originalCents, balance: invoiceBalance(invoice, withheld) } : null,
    claims,
    summary: { acceptedPositions, pendingPositions, reworkPositions, payableLines, warranty },
  };
}

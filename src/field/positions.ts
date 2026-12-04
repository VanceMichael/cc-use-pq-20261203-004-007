import { found, identifier, requireRule, text } from "../domain/shared.js";
import type { Actor, Stamp } from "../domain/shared.js";
import { authorizeCustomer } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import type { Position, Quote } from "../offer/quotes.js";
import { VISIT_POSITION } from "../offer/quotes.js";
import type { Completion } from "./work.js";
import type { EvidenceBook } from "./evidence.js";

export type PositionStatus = "pending" | "accepted" | "returned";

export interface PositionDecision {
  kind: "accept" | "return";
  stamp: Stamp;
  /** 该次决定所针对的完工单版本摘要 */
  digest: string;
  reason?: string;
}

export interface PositionRework {
  id: string;
  stamp: Stamp;
  note: string;
  evidenceIds: string[];
}

export interface PositionState {
  position: string;
  label: string;
  status: PositionStatus;
  /** 当前状态所针对的完工单版本摘要 */
  digest?: string;
  /** 追加式决定历史：签收、退回、复签全部保留 */
  decisions: PositionDecision[];
  /** 整改资料轮次 */
  reworks: PositionRework[];
  accepted?: Stamp;
  /** 本位置签收后生成的账单明细编号 */
  invoiceLineIds: string[];
  /** 本位置的签收段是否承担了整次上门费 */
  carriedTravel: boolean;
}

/** visitId -> positionId -> 位置状态 */
export type PositionBook = Record<string, Record<string, PositionState>>;

export function positionMap(quote: Quote): Map<string, Position> {
  return new Map(quote.positions.map(position => [position.id, position]));
}

export function requirePosition(quote: Quote, value: string): Position {
  const id = identifier(value, "位置编号");
  return found(positionMap(quote).get(id), "报价位置：" + id);
}

export function positionStates(book: PositionBook, visitId: string): Record<string, PositionState> {
  return book[visitId] ?? {};
}

export function getPositionState(
  book: PositionBook, visitId: string, positionId: string,
): PositionState | undefined {
  return book[visitId]?.[positionId];
}

export function ensurePositionState(
  book: PositionBook, visitId: string, position: Position,
): PositionState {
  const byVisit = book[visitId] ?? {};
  const existing = byVisit[position.id];
  if (existing) {
    return existing;
  }
  const state: PositionState = {
    position: position.id,
    label: position.label,
    status: "pending",
    decisions: [],
    reworks: [],
    invoiceLineIds: [],
    carriedTravel: false,
  };
  byVisit[position.id] = state;
  book[visitId] = byVisit;
  return state;
}

/** 客户按位置做决定前的统一校验：本人工单、预约仍在现场、摘要对应当前完工单。 */
export function authorizePositionDecision(
  order: Order, visit: { id: string; orderId: string; status: string },
  completion: Completion | undefined, digest: string, actor: Actor,
): Completion {
  authorizeCustomer(order, actor);
  requireRule(visit.orderId === order.id && visit.id === order.liveVisit && visit.status === "onsite",
    "WORK_STAGE", "预约不在待位置确认阶段");
  const ticket = found(completion, "完工确认单");
  requireRule(ticket.digest === digest, "WORK_DIGEST", "完工单已更新，请按最新版本签收或退回");
  return ticket;
}

export function acceptPositionState(
  state: PositionState, stamp: Stamp, digest: string,
): PositionState {
  requireRule(state.status !== "accepted", "POSITION_ACCEPTED", "该位置已经签收，不能重复签收");
  state.status = "accepted";
  state.digest = digest;
  state.accepted = stamp;
  state.decisions.push({ kind: "accept", stamp, digest });
  return state;
}

export function returnPositionState(
  state: PositionState, stamp: Stamp, digest: string, reason: string,
): PositionState {
  requireRule(state.status !== "accepted", "POSITION_ACCEPTED", "该位置已签收；如对收费有异议请发起售后");
  const lastDecision = state.decisions.at(-1);
  requireRule(!lastDecision || !(lastDecision.kind === "return" && lastDecision.digest === digest),
    "POSITION_DUPLICATE", "该位置的此版本已退回");
  const why = text(reason, "退回原因", 800);
  state.status = "returned";
  state.digest = digest;
  state.decisions.push({ kind: "return", stamp, digest, reason: why });
  return state;
}

export interface ReworkInput {
  id: string;
  note: string;
  evidenceIds?: string[];
}

export function recordPositionRework(
  state: PositionState, input: ReworkInput, stamp: Stamp,
): PositionRework {
  requireRule(state.status === "returned", "REWORK_STAGE", "只有被退回的位置才能登记整改资料");
  const id = identifier(input.id, "整改资料号");
  requireRule(!state.reworks.some(item => item.id === id), "REWORK_EXISTS", "整改资料号已使用");
  const evidenceIds = input.evidenceIds ?? [];
  requireRule(evidenceIds.length <= 30, "EVIDENCE_LIMIT", "整改凭证数量过多", 400);
  const record: PositionRework = {
    id,
    stamp,
    note: text(input.note, "整改说明", 800),
    evidenceIds: [...evidenceIds],
  };
  state.reworks.push(record);
  return record;
}

/** 报价中的全部位置是否都已签收——最后一处办完后才收拢工单。 */
export function allPositionsAccepted(book: PositionBook, quote: Quote, visitId: string): boolean {
  const states = positionStates(book, visitId);
  return quote.positions.every(position => states[position.id]?.status === "accepted");
}

/** 各位置退回决定所针对的完工单摘要，用于判断旧版本是否被合法替换。 */
export function returnedDigests(book: PositionBook, visitId: string): Set<string> {
  const result = new Set<string>();
  for (const state of Object.values(positionStates(book, visitId))) {
    for (const decision of state.decisions) {
      if (decision.kind === "return") {
        result.add(decision.digest);
      }
    }
  }
  return result;
}

export function hasPositionSplit(book: PositionBook, visitId: string): boolean {
  return Object.keys(positionStates(book, visitId)).length > 0;
}

/** 某位置名下、需要随该位置签收计费的报价明细（整次上门费单独处理）。 */
export function positionBillLines(quote: Quote, positionId: string) {
  return quote.lines.filter(line => line.position === positionId && line.price.kind !== "travel");
}

export function travelLine(quote: Quote) {
  return quote.lines.find(line => line.price.kind === "travel");
}

export function isVisitTravelPosition(position: string): boolean {
  return position === VISIT_POSITION;
}

/** 校验整改凭证确实属于本预约且挂在该位置的明细下。 */
export function checkPositionEvidence(
  evidence: EvidenceBook, visitId: string, lineIds: readonly string[], ids: readonly string[],
): void {
  const allowed = new Set(lineIds);
  const records = ids.map(id => found(evidence[identifier(id, "凭证号")], "现场凭证"));
  requireRule(
    records.every(item => item.visitId === visitId && allowed.has(item.lineId)),
    "EVIDENCE_SCOPE", "整改凭证来自其他预约或位置",
  );
}

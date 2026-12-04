import { distinct, found, identifier, integer, requireRule, role, text, total } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { Quote } from "../offer/quotes.js";
import { assigned } from "./calendar.js";
import type { Visit } from "./calendar.js";

export interface InventoryItem {
  area: string;
  code: string;
  onHand: number;
}
export interface StockHoldItem {
  code: string;
  quantity: number;
  /** 累计已实际扣减库存的数量（含提前领用与分位置签收结算） */
  used?: number;
}
export interface StockHold {
  visitId: string;
  quoteId: string;
  area: string;
  items: StockHoldItem[];
  state: "held" | "released" | "consumed";
  opened: Stamp;
  closed?: Stamp;
}
export interface Movement {
  area: string;
  code: string;
  amount: number;
  after: number;
  reason: string;
  stamp: Stamp;
}
export interface MaterialIssue {
  id: string;
  visitId: string;
  area: string;
  code: string;
  quantity: number;
  /** 实际领用时归属的位置 */
  position: string;
  /** 与该件材料共用的其他位置 */
  sharedWith: string[];
  note: string;
  stamp: Stamp;
}
export interface Warehouse {
  counts: Record<string, InventoryItem>;
  holds: Record<string, StockHold>;
  movements: Movement[];
  issues: MaterialIssue[];
}
function key(area: string, code: string): string {
  return area + ":" + code;
}

export function stockBalance(stock: Warehouse, area: string, code: string) {
  const onHand = stock.counts[key(area, code)]?.onHand ?? 0;
  const held = total(Object.values(stock.holds)
    .filter(hold => hold.area === area && hold.state === "held")
    .flatMap(hold => hold.items
      .filter(item => item.code === code)
      .map(item => Math.max(item.quantity - (item.used ?? 0), 0))), "已预留库存");
  return { area, code, onHand, held, available: onHand - held };
}

export function postMovement(
  stock: Warehouse, areaValue: string, codeValue: string, amount: number, why: string, stamp: Stamp,
): Movement {
  role(stamp.by, "desk");
  const area = identifier(areaValue, "仓库区域");
  const code = identifier(codeValue, "材料编号");
  integer(amount, "库存变化数量", -1_000_000, 1_000_000);
  requireRule(amount !== 0, "STOCK_ZERO", "库存变化不能为零", 400);
  const reason = text(why, "库存调整原因");
  const balance = stockBalance(stock, area, code);
  const after = balance.onHand + amount;
  requireRule(after >= balance.held, "STOCK_RESERVED", "库存调整会侵占已预约用料");
  const movement = { area, code, amount, after, reason, stamp };
  stock.counts[key(area, code)] = { area, code, onHand: after };
  stock.movements.push(movement);
  return movement;
}

export function holdParts(stock: Warehouse, area: string, visit: Visit, quote: Quote, stamp: Stamp): StockHold {
  requireRule(!stock.holds[visit.id], "HOLD_EXISTS", "预约已有库存预留");
  requireRule(quote.id === visit.quoteId, "HOLD_QUOTE", "库存计划与预约报价不符");
  const items = quote.lines
    .filter(line => line.price.kind === "part")
    .map(line => ({ code: line.price.code, quantity: line.quantity }));
  for (const item of items) {
    const balance = stockBalance(stock, area, item.code);
    requireRule(balance.available >= item.quantity, "STOCK_SHORT", "区域库存不足：" + item.code);
  }
  const hold: StockHold = {
    visitId: visit.id, quoteId: quote.id, area, items, state: "held", opened: stamp,
  };
  stock.holds[visit.id] = hold;
  return hold;
}

export function releaseParts(stock: Warehouse, visit: Visit, stamp: Stamp): StockHold {
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  hold.state = "released";
  hold.closed = stamp;
  return hold;
}

export function consumeParts(
  stock: Warehouse, visit: Visit, quantities: ReadonlyMap<string, number>, stamp: Stamp,
): StockHold {
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  for (const code of quantities.keys()) {
    requireRule(hold.items.some(item => item.code === code), "HOLD_LINE", "记录使用了报价外材料");
  }
  for (const item of hold.items) {
    const used = integer(quantities.get(item.code) ?? 0, "实用数量", 0, item.quantity);
    item.used = used;
    if (!used) {
      continue;
    }
    const entry = found(stock.counts[key(hold.area, item.code)], "材料库存");
    requireRule(entry.onHand >= used, "STOCK_RECONCILE", "库存账与预留不一致");
    entry.onHand -= used;
    stock.movements.push({
      area: hold.area, code: item.code, amount: -used, after: entry.onHand, reason: visit.id, stamp,
    });
  }
  hold.state = "consumed";
  hold.closed = stamp;
  return hold;
}

export interface MaterialIssueInput {
  id: string;
  visit: Visit;
  code: string;
  quantity: number;
  position: string;
  sharedWith?: string[];
  note?: string;
}

/**
 * 技师明确登记一件材料的实际领用时间。登记即扣减库存并留下流水；
 * 同一件材料被多个位置共用时，只在此处扣一次，后续位置签收按已扣数量核销。
 */
export function issueMaterial(stock: Warehouse, input: MaterialIssueInput, stamp: Stamp): MaterialIssue {
  const visit = input.visit;
  assigned(visit, stamp);
  requireRule(visit.status === "onsite", "MATERIAL_STAGE", "只有到场施工阶段才能登记材料领用");
  const id = identifier(input.id, "领用记录号");
  requireRule(!stock.issues.some(item => item.id === id), "MATERIAL_ISSUE_EXISTS", "材料领用记录号已使用");
  const code = identifier(input.code, "材料编号");
  const quantity = integer(input.quantity, "领用数量", 1, 1_000_000);
  const position = identifier(input.position, "位置编号");
  const sharedWith = (input.sharedWith ?? []).map(value => identifier(value, "共用位置"));
  distinct(sharedWith, "共用位置");
  const note = input.note === undefined ? "材料实际领用" : text(input.note, "领用说明", 200);
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭，不能再登记领用");
  const item = found(hold.items.find(entry => entry.code === code), "预留材料：" + code);
  const issued = total(
    stock.issues.filter(entry => entry.visitId === visit.id && entry.code === code).map(entry => entry.quantity),
    "已领用数量",
  );
  requireRule(issued + quantity <= item.quantity, "MATERIAL_QTY", "累计领用数量不能超过报价预留数量");
  const entry = found(stock.counts[key(hold.area, code)], "材料库存");
  requireRule(entry.onHand >= quantity, "STOCK_RECONCILE", "库存账与实物不一致");
  entry.onHand -= quantity;
  stock.movements.push({
    area: hold.area, code, amount: -quantity, after: entry.onHand,
    reason: "材料领用 " + id, stamp,
  });
  item.used = (item.used ?? 0) + quantity;
  const issue: MaterialIssue = {
    id, visitId: visit.id, area: hold.area, code, quantity, position, sharedWith, note, stamp,
  };
  stock.issues.push(issue);
  return issue;
}

/**
 * 按位置签收结算材料：只补扣“本次确认数量”超出此前已领用/已结算的差额，
 * 已通过 issueMaterial 扣过的共用材料不会再次扣库存。
 */
export function consumePositionParts(
  stock: Warehouse, visit: Visit, quantities: ReadonlyMap<string, number>, stamp: Stamp,
): StockHold {
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  for (const code of quantities.keys()) {
    const item = found(hold.items.find(entry => entry.code === code), "预留材料：" + code);
    const target = integer(quantities.get(code) ?? 0, "结算材料数量", 0, item.quantity);
    const already = item.used ?? 0;
    if (target > already) {
      const delta = target - already;
      const entry = found(stock.counts[key(hold.area, code)], "材料库存");
      requireRule(entry.onHand >= delta, "STOCK_RECONCILE", "库存账与预留不一致");
      entry.onHand -= delta;
      stock.movements.push({
        area: hold.area, code, amount: -delta, after: entry.onHand, reason: visit.id, stamp,
      });
      item.used = target;
    }
  }
  return hold;
}

/** 最后一个位置办完时收拢预留：不再补扣，只把预留标记为已消耗。 */
export function finalizeHold(stock: Warehouse, visit: Visit, stamp: Stamp): StockHold {
  const hold = found(stock.holds[visit.id], "预约库存预留");
  if (hold.state === "consumed") {
    return hold;
  }
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  for (const item of hold.items) {
    item.used ??= 0;
  }
  hold.state = "consumed";
  hold.closed = stamp;
  return hold;
}

/** 该预约下的材料领用记录（按时间排序）。 */
export function issuesForVisit(stock: Warehouse, visitId: string): MaterialIssue[] {
  return stock.issues
    .filter(item => item.visitId === visitId)
    .sort((a, b) => a.stamp.at - b.stamp.at || a.id.localeCompare(b.id));
}

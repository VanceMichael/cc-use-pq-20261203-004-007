import test from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { repairServer } from "../src/http/server.js";
import { demoSplit } from "../src/demo-split.js";
import { scenario, desk, owner, outsider, tech, reviewer, finance, start, slot, hour, day, digest } from "./scenario.js";
import type { Scenario } from "./scenario.js";
import { positionBoardQuery } from "../src/service/queries.js";
import { deskQueue } from "../src/operations/worklist.js";
import { finalDossier } from "../src/operations/dossier.js";
import { reconcile } from "../src/operations/reconcile.js";
import { stockBalance } from "../src/dispatch/materials.js";
import type { Quote } from "../src/offer/quotes.js";
import type { Completion } from "../src/field/work.js";
import type { MaterialIssue } from "../src/dispatch/materials.js";

const SPLIT_CATALOG = [
  { code: "k-labor", label: "厨房检修人工", category: "pipe", kind: "labor" as const,
    cents: 8000, minutes: 40, minQuantity: 1, maxQuantity: 3, warrantyDays: 30 },
  { code: "k-ring", label: "共用密封件", category: "pipe", kind: "part" as const,
    cents: 2500, minutes: 0, minQuantity: 1, maxQuantity: 3, warrantyDays: 90 },
  { code: "b-labor", label: "卫生间检修人工", category: "pipe", kind: "labor" as const,
    cents: 7000, minutes: 45, minQuantity: 1, maxQuantity: 3, warrantyDays: 30 },
  { code: "b-valve", label: "卫生间角阀", category: "pipe", kind: "part" as const,
    cents: 3000, minutes: 0, minQuantity: 1, maxQuantity: 3, warrantyDays: 90 },
  { code: "trip", label: "上门费", category: "pipe", kind: "travel" as const,
    cents: 500, minutes: 0, minQuantity: 1, maxQuantity: 1, warrantyDays: 0 },
];

function publishSplit(s: Scenario): void {
  s.act("price.publish", desk, { id: "psplit", effectiveAt: start, entries: SPLIT_CATALOG });
  s.act("shift.register", desk, { id: "s1", employee: tech.id, area: "north",
    start: slot, end: slot + 3 * hour, categories: ["pipe"] });
}

function openSplitOrder(s: Scenario): Quote {
  s.act("order.open", owner, { id: "repair", customer: owner.id, asset: "multi", category: "pipe",
    issue: "厨房与卫生间多处维修", location: { area: "north", site: "合成小区", accessNote: "联系住户" } });
  const q = s.act("quote.issue", desk, {
    order: "repair", id: "offer", validUntil: start + hour,
    positions: [
      { id: "kitchen", label: "厨房" },
      { id: "bathroom", label: "卫生间" },
    ],
    selections: [
      { code: "k-labor", quantity: 1, scope: "厨房水槽", position: "kitchen" },
      { code: "k-ring", quantity: 1, scope: "厨房与卫生间共用密封", position: "kitchen" },
      { code: "b-labor", quantity: 1, scope: "卫生间", position: "bathroom" },
      { code: "b-valve", quantity: 1, scope: "卫生间角阀", position: "bathroom" },
      { code: "trip", quantity: 1, scope: "整次上门" },
    ],
  }).value as Quote;
  s.act("quote.confirm", owner, { order: "repair", quote: q.id, digest: q.digest });
  s.act("stock.adjust", desk, { area: "north", code: "k-ring", amount: 1, reason: "共用密封件到货" });
  s.act("stock.adjust", desk, { area: "north", code: "b-valve", amount: 1, reason: "角阀到货" });
  s.act("visit.schedule", desk, { id: "v1", order: "repair", shift: "s1", start: slot, end: slot + 2 * hour });
  s.setTime(slot + 1);
  s.act("visit.begin", tech, { visit: "v1" });
  return q;
}

function recordProof(s: Scenario, lineId: string, kinds: readonly string[], prefix = ""): string[] {
  return kinds.map(kind => {
    const id = prefix + lineId + "-" + kind;
    s.act("evidence.record", tech, { visit: "v1", lineId, kind: kind as never, id, sha256: digest, note: "现场登记 " + id });
    return id;
  });
}

/** 完成全部施工记录并发出第一版完工单 D1。 */
function sendFirstTicket(s: Scenario): Completion {
  const kLabor = recordProof(s, "k-labor", ["before", "after"]);
  s.act("work.log", tech, { visit: "v1", lineId: "k-labor", quantity: 1, evidenceIds: kLabor, outcome: "厨房人工完成" });
  const kRing = recordProof(s, "k-ring", ["before", "after", "serial"]);
  s.act("work.log", tech, { visit: "v1", lineId: "k-ring", quantity: 1, evidenceIds: kRing, outcome: "共用密封件已安装" });
  const bLabor = recordProof(s, "b-labor", ["before", "after"]);
  s.act("work.log", tech, { visit: "v1", lineId: "b-labor", quantity: 1, evidenceIds: bLabor, outcome: "卫生间人工完成待复查" });
  const bValve = recordProof(s, "b-valve", ["before", "after", "serial"]);
  s.act("work.log", tech, { visit: "v1", lineId: "b-valve", quantity: 1, evidenceIds: bValve, outcome: "角阀已安装" });
  s.act("work.log", tech, { visit: "v1", lineId: "trip", quantity: 1, evidenceIds: [], outcome: "已整次上门" });
  return s.act("work.send", tech, { visit: "v1" }).value as Completion;
}

test("同一完工单按位置签收厨房、退回卫生间：分账起保、共用材料不重扣、上门费只出一次且异议可追查", t => {
  const s = scenario();
  t.after(() => s.db.close());
  publishSplit(s);
  openSplitOrder(s);
  const d1 = sendFirstTicket(s);
  const atIssue = slot + 5 * 60_000;
  const atKSign = slot + 10 * 60_000;
  const atClaim = slot + 15 * 60_000;
  const atReturn = slot + 20 * 60_000;
  const atRework = slot + 30 * 60_000;
  const atSend2 = slot + 40 * 60_000;
  const atBSign = slot + 50 * 60_000;

  // 技师明确登记共用密封件的实际领用时间：一件材料供两个位置，此刻即扣库存。
  s.setTime(atIssue);
  const issue = s.act("material.issue", tech, {
    id: "ring-issue-1", visit: "v1", code: "k-ring", quantity: 1,
    position: "kitchen", sharedWith: ["bathroom"], note: "一件密封件厨房卫生间共用",
  }).value as MaterialIssue;
  assert.equal(issue.stamp.at, atIssue);
  assert.deepEqual(issue.sharedWith, ["bathroom"]);
  assert.equal(stockBalance(s.db.read().value.warehouse, "north", "k-ring").onHand, 0);
  assert.equal(stockBalance(s.db.read().value.warehouse, "north", "k-ring").held, 0);
  assert.throws(() => s.act("material.issue", tech, {
    id: "ring-issue-1", visit: "v1", code: "k-ring", quantity: 1, position: "kitchen",
  }, { token: "issue-dup-entity" }), { code: "MATERIAL_ISSUE_EXISTS" });

  // 客户先签收厨房（D1）。
  s.setTime(atKSign);
  const kSign = s.act("work.position.confirm", owner, {
    visit: "v1", position: "kitchen", digest: d1.digest,
  }).value as { status: string; closed: boolean; orderOutcome: string; invoice: string; segment: { carriedTravel: boolean } };
  assert.equal(kSign.status, "accepted");
  assert.equal(kSign.closed, false);
  assert.equal(kSign.orderOutcome, "open");
  assert.equal(kSign.invoice, "repair");
  assert.equal(kSign.segment.carriedTravel, true);

  const stateAfterK = s.db.read().value;
  const invoiceK = stateAfterK.invoices.repair!;
  assert.deepEqual(invoiceK.lines.map(line => line.id).sort(), ["k-labor", "k-ring", "trip"]);
  assert.equal(invoiceK.originalCents, 11_000);
  assert.equal(invoiceK.segments.length, 1);
  assert.equal(invoiceK.lines.find(line => line.id === "k-labor")!.billedAt, atKSign);
  assert.equal(invoiceK.lines.find(line => line.id === "trip")!.position, "visit");
  assert.equal(stateAfterK.orders.repair!.outcome, "open");
  assert.equal(stateAfterK.calendar.visits.v1!.status, "onsite");
  // 共用材料在领用记录里已扣过，厨房签收不得再扣一次。
  const ringMoves = stateAfterK.warehouse.movements.filter(m => m.code === "k-ring");
  assert.equal(ringMoves.filter(m => m.amount < 0).length, 1);
  assert.deepEqual(ringMoves.map(m => m.amount), [1, -1]);
  assert.equal(stateAfterK.warehouse.holds.v1!.items.find(i => i.code === "k-ring")!.used, 1);

  // 位置看板：厨房应付/起保可查，卫生间仍待决定，上门费由厨房段承担。
  const boardK = positionBoardQuery(s.db, "repair", owner);
  assert.deepEqual(boardK.summary.acceptedPositions, ["kitchen"]);
  assert.deepEqual(boardK.summary.pendingPositions, ["bathroom"]);
  assert.equal(boardK.positions.find(p => p.id === "kitchen")!.status, "accepted");
  const kitchenView = boardK.positions.find(p => p.id === "kitchen")!;
  const ringLine = kitchenView.lines.find(l => l.lineId === "k-ring")!;
  assert.equal(ringLine.quotedCentsPerUnit, 2500);
  assert.equal(ringLine.actualQuantity, 1);
  assert.ok(ringLine.evidence.some(e => e.kind === "serial"));
  assert.equal(ringLine.billed!.warrantyUntil, atKSign + 90 * day);
  assert.equal(boardK.travel!.borneByPosition, "kitchen");
  assert.equal(boardK.travel!.billed, true);
  assert.equal(boardK.invoice!.balance.due, 11_000);

  // 厨房段立刻可以收款。
  s.act("payment.record", finance, { invoice: "repair", id: "pay-kitchen", cents: 11_000, channel: "counter" });

  // 先签收的厨房后来对上门费提收费异议：认定、冲减、退款全程可追查，且不影响未办卫生间。
  s.setTime(atClaim);
  s.act("claim.open", owner, { order: "repair", id: "trip-dispute", lineId: "trip",
    kind: "charge", issue: "上门费承诺减免", sha256: digest });
  s.act("claim.assess", reviewer, { claim: "trip-dispute", remedy: "refund", cents: 300, note: "上门费认定减收300" });
  s.act("claim.resolve", reviewer, { claim: "trip-dispute", note: "已核实并冲减上门费" });
  s.act("refund.record", finance, { invoice: "repair", id: "ref-trip", cents: 300 });
  const boardClaim = positionBoardQuery(s.db, "repair", owner);
  assert.equal(boardClaim.travel!.credits[0]!.cents, 300);
  assert.equal(boardClaim.travel!.claims[0]!.status, "resolved");
  assert.equal(boardClaim.travel!.claims[0]!.assessment?.cents, 300);
  assert.equal(boardClaim.invoice!.balance.net, 10_700);
  assert.equal(boardClaim.invoice!.balance.refundable, 0);

  // 客户单独退回卫生间，理由是等照片和复查；厨房状态与账单不被旧完工单整体覆盖。
  s.setTime(atReturn);
  const bReturn = s.act("work.position.object", owner, {
    visit: "v1", position: "bathroom", digest: d1.digest,
    reason: "卫生间照片不清晰，需补充照片并等待复查结果",
  }).value as { status: string };
  assert.equal(bReturn.status, "returned");
  const stateAfterReturn = s.db.read().value;
  assert.equal(stateAfterReturn.field.positions.v1!.kitchen!.status, "accepted");
  assert.equal(stateAfterReturn.field.positions.v1!.kitchen!.decisions.length, 1);
  assert.equal(stateAfterReturn.field.positions.v1!.bathroom!.status, "returned");
  assert.equal(stateAfterReturn.invoices.repair!.lines.length, 3);
  assert.equal(stateAfterReturn.field.completion.v1![0]!.accepted, undefined);
  assert.equal(stateAfterReturn.field.completion.v1![0]!.objections.length, 0);

  const reworkQueue = deskQueue(s.db, desk, "position-rework", 10).items;
  assert.equal(reworkQueue[0]?.order, "repair");
  assert.ok(reworkQueue[0]?.detail.some(d => d.includes("卫生间照片不清晰")));
  assert.equal(deskQueue(s.db, desk, "partial-signoff", 10).total, 0);

  // 已进入位置流程后，旧的整单确认/异议通道必须拒绝，避免整体状态覆盖。
  assert.throws(() => s.act("work.confirm", owner, { visit: "v1", digest: d1.digest }), { code: "POSITION_SPLIT" });
  assert.throws(() => s.act("work.object", owner, { visit: "v1", digest: d1.digest, reason: "整单异议" }), { code: "POSITION_SPLIT" });
  assert.throws(() => s.act("work.position.confirm", outsider, {
    visit: "v1", position: "kitchen", digest: d1.digest,
  }), { code: "OWNER" });
  assert.throws(() => s.act("work.position.rework", owner, {
    visit: "v1", position: "bathroom", id: "wrong-actor", note: "客户不能登记整改",
  }), { code: "ROLE" });

  // 技师为卫生间登记独立整改资料与新凭证；已签收厨房的记录被锁定。
  s.setTime(atRework);
  const bLaborAfter2 = recordProof(s, "b-labor", ["after"], "rew-");
  const bValveAfter2 = recordProof(s, "b-valve", ["after"], "rew-");
  const recheck = s.act("evidence.record", tech, {
    id: "b-recheck", visit: "v1", lineId: "b-labor", kind: "worksheet",
    sha256: digest, note: "卫生间复查记录",
  }).value;
  void recheck;
  const rework = s.act("work.position.rework", tech, {
    visit: "v1", position: "bathroom", id: "bw-1",
    note: "补拍卫生间完工照片，完成复查",
    evidenceIds: [...bLaborAfter2, ...bValveAfter2, "b-recheck"],
  }).value as { rework: { id: string; evidenceIds: string[] } };
  assert.equal(rework.rework.id, "bw-1");
  assert.deepEqual(rework.rework.evidenceIds.sort(), ["b-recheck", "rew-b-labor-after", "rew-b-valve-after"]);
  assert.throws(() => s.act("work.position.rework", tech, {
    visit: "v1", position: "kitchen", id: "bw-bad", note: "厨房未退回不能整改",
  }), { code: "REWORK_STAGE" });
  assert.throws(() => s.act("work.log", tech, {
    visit: "v1", lineId: "k-labor", quantity: 1,
    evidenceIds: ["k-labor-before", "k-labor-after"], outcome: "试图改已签厨房",
  }), { code: "POSITION_FROZEN" });
  assert.throws(() => s.act("evidence.record", tech, {
    id: "k-extra", visit: "v1", lineId: "k-labor", kind: "after", sha256: digest, note: "已签位置补图",
  }), { code: "POSITION_FROZEN" });

  // 卫生间整改后更新施工记录（引用旧照片与新照片），发出第二版完工单。
  s.act("work.log", tech, {
    visit: "v1", lineId: "b-labor", quantity: 1,
    evidenceIds: ["b-labor-before", "b-labor-after", "rew-b-labor-after", "b-recheck"],
    outcome: "卫生间整改完成，复查无渗漏",
  });
  s.act("work.log", tech, {
    visit: "v1", lineId: "b-valve", quantity: 1,
    evidenceIds: ["b-valve-before", "b-valve-after", "b-valve-serial", "rew-b-valve-after"],
    outcome: "角阀整改后复查合格",
  });
  s.setTime(atSend2);
  const d2 = s.act("work.send", tech, { visit: "v1" }).value as Completion;
  assert.notEqual(d2.digest, d1.digest);
  const versions = s.db.read().value.field.completion.v1!;
  assert.equal(versions.length, 2);
  // 原异议与旧照片快照继续可回查：D1 里卫生间仍是最初的凭证集合。
  const d1BLabor = d1.lines.find(line => line.lineId === "b-labor")!;
  assert.deepEqual(d1BLabor.evidenceIds, ["b-labor-before", "b-labor-after"]);
  assert.ok(s.db.read().value.evidence["b-labor-after"]);
  assert.ok(s.db.read().value.field.positions.v1!.bathroom!.decisions.some(d => d.kind === "return" && d.digest === d1.digest));
  // 用旧摘要复签会被拒绝，必须对最新版本复签。
  assert.throws(() => s.act("work.position.confirm", owner, {
    visit: "v1", position: "bathroom", digest: d1.digest,
  }), { code: "WORK_DIGEST" });

  // 卫生间复签：追加第二段账单，收拢整单。
  s.setTime(atBSign);
  const bSign = s.act("work.position.confirm", owner, {
    visit: "v1", position: "bathroom", digest: d2.digest,
  }).value as { closed: boolean; orderOutcome: string; segment: { cents?: number; carriedTravel: boolean } };
  assert.equal(bSign.closed, true);
  assert.equal(bSign.orderOutcome, "completed");
  assert.equal(bSign.segment.carriedTravel, false);

  const finalState = s.db.read().value;
  const invoice = finalState.invoices.repair!;
  assert.deepEqual(invoice.lines.map(line => line.id).sort(),
    ["b-labor", "b-valve", "k-labor", "k-ring", "trip"].sort());
  assert.equal(invoice.originalCents, 21_000);
  assert.equal(invoice.segments.length, 2);
  assert.equal(finalState.orders.repair!.outcome, "completed");
  assert.equal(finalState.calendar.visits.v1!.status, "finished");
  assert.equal(finalState.warehouse.holds.v1!.state, "consumed");
  // 共用材料全程只有一次扣减；卫生间自有角阀在其签收段扣一次。
  const finalRingMoves = finalState.warehouse.movements.filter(m => m.code === "k-ring");
  assert.equal(finalRingMoves.filter(m => m.amount < 0).length, 1);
  assert.deepEqual(finalRingMoves.map(m => m.after), [1, 0]);
  const valveMoves = finalState.warehouse.movements.filter(m => m.code === "b-valve");
  assert.equal(valveMoves.filter(m => m.amount < 0).length, 1);
  assert.deepEqual(valveMoves.map(m => m.amount), [1, -1]);
  assert.deepEqual(reconcile(finalState), []);

  // 客户最终分别查到：哪些应付、哪些起保、哪些已整改完成。
  const finalBoard = positionBoardQuery(s.db, "repair", owner);
  assert.deepEqual(finalBoard.summary.acceptedPositions.sort(), ["bathroom", "kitchen"]);
  assert.deepEqual(finalBoard.summary.reworkPositions, []);
  assert.equal(finalBoard.summary.warranty.length, 4);
  const warrantyByLine = Object.fromEntries(finalBoard.summary.warranty.map(w => [w.lineId, w]));
  assert.equal(warrantyByLine["k-labor"]!.coveredUntil, atKSign + 30 * day);
  assert.equal(warrantyByLine["k-ring"]!.coveredUntil, atKSign + 90 * day);
  assert.equal(warrantyByLine["b-labor"]!.coveredUntil, atBSign + 30 * day);
  assert.equal(warrantyByLine["b-valve"]!.coveredUntil, atBSign + 90 * day);
  assert.equal(finalBoard.invoice!.balance.due, 10_000);
  // 卫生间段的 10000 元应收随后收齐，上门费部分不再重复出账。
  s.act("payment.record", finance, { invoice: "repair", id: "pay-bath", cents: 10_000, channel: "bank" });
  const settled = positionBoardQuery(s.db, "repair", owner);
  assert.equal(settled.invoice!.balance.due, 0);
  assert.equal(settled.invoice!.balance.paid, 21_000);

  // 凭据包以分位置形态生成，包含整改资料、领用记录与上门费认定。
  const dossier = finalDossier(s.db, "repair", owner);
  assert.equal(dossier.mode, "positions");
  assert.equal(dossier.positions.positions.length, 2);
  assert.equal(dossier.materialIssues[0].id, "ring-issue-1");
  assert.equal(dossier.aftercare[0].id, "trip-dispute");
  assert.equal(dossier.completion.versions.length, 2);
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("先退回后签收同样互不覆盖，别名动作与 stock.issue 走通完整复签", t => {
  const s = scenario();
  t.after(() => s.db.close());
  publishSplit(s);
  openSplitOrder(s);
  const d1 = sendFirstTicket(s);

  s.setTime(slot + 5 * 60_000);
  // 用别名登记共用材料领用。
  const issue = s.act("stock.issue", tech, {
    id: "ring-issue-2", visit: "v1", code: "k-ring", quantity: 1,
    position: "kitchen", sharedWith: ["bathroom"], note: "别名通道领用",
  }).value as MaterialIssue;
  assert.equal(issue.id, "ring-issue-2");

  // 先用别名退回卫生间（位置字段用 location）。
  s.setTime(slot + 10 * 60_000);
  const returned = s.act("work.return", owner, {
    visit: "v1", location: "bathroom", digest: d1.digest, reason: "复查结果未出，先退回",
  }).value as { status: string };
  assert.equal(returned.status, "returned");

  // 厨房随后 canonical 签收，上门费由第一个签收位置（厨房）承担。
  s.setTime(slot + 15 * 60_000);
  const kSign = s.act("work.position.confirm", owner, {
    visit: "v1", position: "kitchen", digest: d1.digest,
  }).value as { closed: boolean };
  assert.equal(kSign.closed, false);
  assert.equal(s.db.read().value.invoices.repair!.lines.some(l => l.id === "trip"), true);

  // 别名登记卫生间整改资料（位置字段用 positionId）。
  s.setTime(slot + 25 * 60_000);
  const reworkEvidence = recordProof(s, "b-labor", ["after"], "rw2-");
  s.act("work.rework", tech, {
    visit: "v1", positionId: "bathroom", id: "bw2-1", note: "补充复查照片", evidenceIds: reworkEvidence,
  });
  s.act("work.log", tech, {
    visit: "v1", lineId: "b-labor", quantity: 1,
    evidenceIds: ["b-labor-before", "b-labor-after", "rw2-b-labor-after"], outcome: "复查合格",
  });
  const d2 = s.act("work.send", tech, { visit: "v1" }).value as Completion;

  // 别名 work.sign + positionId 复签卫生间，整单收拢。
  s.setTime(slot + 35 * 60_000);
  const bSign = s.act("work.sign", owner, {
    visit: "v1", positionId: "bathroom", digest: d2.digest,
  }).value as { closed: boolean; orderOutcome: string };
  assert.equal(bSign.closed, true);
  assert.equal(bSign.orderOutcome, "completed");
  const state = s.db.read().value;
  assert.equal(state.invoices.repair!.originalCents, 21_000);
  assert.equal(state.warehouse.movements.filter(m => m.code === "k-ring" && m.amount < 0).length, 1);
  assert.deepEqual(reconcile(state), []);
  const board = positionBoardQuery(s.db, "repair", owner);
  assert.deepEqual(board.summary.acceptedPositions.sort(), ["bathroom", "kitchen"]);
});

test("无显式位置的旧报价可用默认位置一次签收并等价收拢整单", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.arrival();
  const done = s.performed();
  const sign = s.act("work.position.confirm", owner, {
    visit: "v1", position: "site", digest: done.digest,
  }).value as { closed: boolean; invoiceLines: Array<{ id: string; cents: number }> };
  assert.equal(sign.closed, true);
  assert.equal(s.db.read().value.orders.repair!.outcome, "completed");
  const invoice = s.db.read().value.invoices.repair!;
  assert.equal(invoice.originalCents, 11_700);
  assert.deepEqual(invoice.lines.map(l => l.id).sort(), ["fit", "part", "trip"]);
  assert.equal(invoice.segments[0]!.kind, "position");
  assert.equal(s.db.read().value.warehouse.holds.v1!.state, "consumed");
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("旧 work.confirm/work.object 携带 position 时同样路由到位置流程", t => {
  const s = scenario();
  t.after(() => s.db.close());
  publishSplit(s);
  openSplitOrder(s);
  const d1 = sendFirstTicket(s);
  const obj = s.act("work.object", owner, {
    visit: "v1", position: "bathroom", digest: d1.digest, reason: "兼容入口按位置退回",
  }).value as { status: string };
  assert.equal(obj.status, "returned");
  const conf = s.act("work.confirm", owner, {
    visit: "v1", position: "kitchen", digest: d1.digest,
  }).value as { closed: boolean; orderOutcome: string };
  assert.equal(conf.closed, false);
  assert.equal(conf.orderOutcome, "open");
  assert.equal(s.db.read().value.invoices.repair!.originalCents, 11_000);
  assert.throws(() => s.act("work.confirm", owner, { visit: "v1", digest: d1.digest }), { code: "POSITION_SPLIT" });
  assert.throws(() => s.act("work.object", owner, { visit: "v1", digest: d1.digest, reason: "整单" }), { code: "POSITION_SPLIT" });
});

test("位置看板 HTTP 接口对客户返回位置与别名视图，跨客户读取被拒", async t => {
  const s = scenario();
  t.after(() => s.db.close());
  publishSplit(s);
  openSplitOrder(s);
  sendFirstTicket(s);
  const server = repairServer(s.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const ownerHeaders = { "x-repair-actor": owner.id, "x-repair-role": owner.role };
  const res = await fetch(root + "/orders/repair/positions", { headers: ownerHeaders });
  assert.equal(res.status, 200);
  const body = await res.json() as { positions: unknown[]; locations: unknown[]; summary: { pendingPositions: string[] } };
  assert.equal(body.positions.length, 2);
  assert.equal(body.locations.length, 2);
  assert.deepEqual(body.summary.pendingPositions, ["kitchen", "bathroom"]);
  const foreign = await fetch(root + "/orders/repair/positions", {
    headers: { "x-repair-actor": outsider.id, "x-repair-role": outsider.role },
  });
  assert.equal(foreign.status, 403);
  const missing = await fetch(root + "/orders/repair/positions");
  assert.equal(missing.status, 401);
});

test("多位置分签验收演示（HTTP 全链路）产出与业务规则一致的摘要", async () => {
  const summary = await demoSplit();
  assert.deepEqual(summary, {
    工单状态: "completed",
    位置数量: 2,
    厨房签收段金额分: 11_000,
    卫生间复签段金额分: 10_000,
    账单原始合计分: 21_000,
    上门费承担位置: "厨房",
    上门费认定冲减分: 300,
    共用密封件扣减次数: 1,
    起保明细数: 4,
    最终应收余额分: 0,
    对账发现数: 0,
    完工单版本数: 2,
  });
});

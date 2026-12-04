import { request } from "node:http";
import { once } from "node:events";
import { strict as assert } from "node:assert";
import type { AddressInfo } from "node:net";
import { Ledger } from "./persistence/database.js";
import { repairServer } from "./http/server.js";
import type { Actor } from "./domain/shared.js";
import { fingerprint } from "./domain/shared.js";
import type { ActionInputs } from "./service/actions.js";

type Client = (method: string, path: string, user: Actor, body?: unknown) => Promise<{ status: number; data: any }>;

function demoClient(port: number): Client {
  return (method, path, user, body) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string | number> = {
      "X-Repair-Actor": user.id, "X-Repair-Role": user.role,
    };
    if (raw) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = raw.length;
    }
    const req = request({ host: "127.0.0.1", port, method, path, headers, timeout: 4000 }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (data: Buffer) => chunks.push(data));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("演示请求超时")));
    req.on("error", reject);
    req.end(raw);
  });
}

/**
 * 多位置分签验收：厨房先签收立即出账起保，卫生间退回整改后复签；
 * 共用材料只扣一次，整次上门费只随第一个签收位置出账，收费异议可追查。
 */
export async function demoSplit(): Promise<Record<string, unknown>> {
  let now = Date.UTC(2026, 11, 4, 2);
  const db = new Ledger(":memory:", () => now);
  const server = repairServer(db);
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const client = demoClient(port);
    const desk: Actor = { id: "front-split", role: "desk" };
    const owner: Actor = { id: "client-split", role: "customer" };
    const tech: Actor = { id: "tech-split", role: "technician" };
    const finance: Actor = { id: "finance-split", role: "finance" };
    const reviewer: Actor = { id: "reviewer-split", role: "reviewer" };
    const shiftStart = now + 15 * 60_000;
    const windowEnd = shiftStart + 2 * 3_600_000;
    let attempt = 0;
    const act = async <T>(url: keyof ActionInputs, user: Actor, input: ActionInputs[typeof url]): Promise<T> => {
      const response = await client("POST", "/actions", user, { kind: url, token: "split-" + ++attempt, input });
      assert.equal(response.status, 201, JSON.stringify(response.data));
      return response.data.value as T;
    };
    const get = async (path: string, user: Actor) => {
      const response = await client("GET", path, user);
      assert.equal(response.status, 200, JSON.stringify(response.data));
      return response.data as any;
    };

    await act("price.publish", desk, {
      id: "split-sheet", effectiveAt: now,
      entries: [
        { code: "k-labor", label: "厨房检修人工", category: "plumbing", kind: "labor",
          cents: 8000, minutes: 40, minQuantity: 1, maxQuantity: 3, warrantyDays: 30 },
        { code: "k-ring", label: "厨房卫生间共用密封件", category: "plumbing", kind: "part",
          cents: 2500, minutes: 0, minQuantity: 1, maxQuantity: 3, warrantyDays: 90 },
        { code: "b-labor", label: "卫生间检修人工", category: "plumbing", kind: "labor",
          cents: 7000, minutes: 45, minQuantity: 1, maxQuantity: 3, warrantyDays: 30 },
        { code: "b-valve", label: "卫生间角阀", category: "plumbing", kind: "part",
          cents: 3000, minutes: 0, minQuantity: 1, maxQuantity: 3, warrantyDays: 90 },
        { code: "trip", label: "整次上门费", category: "plumbing", kind: "travel",
          cents: 500, minutes: 0, minQuantity: 1, maxQuantity: 1, warrantyDays: 0 },
      ],
    });
    await act("shift.register", desk, { id: "split-shift", employee: tech.id, area: "north",
      categories: ["plumbing"], start: shiftStart, end: shiftStart + 4 * 3_600_000 });
    await act("order.open", owner, { id: "split-repair", customer: owner.id, category: "plumbing",
      issue: "厨房已修好，卫生间待照片与复查", asset: "multi-faucet",
      location: { area: "north", site: "合成小区三号楼", accessNote: "到门口联系住户" } });
    const quote = await act<{ id: string; digest: string }>("quote.issue", desk, {
      id: "split-offer", order: "split-repair", validUntil: shiftStart + 6 * 3_600_000,
      positions: [
        { id: "kitchen", label: "厨房" },
        { id: "bathroom", label: "卫生间" },
      ],
      selections: [
        { code: "k-labor", quantity: 1, scope: "厨房水槽", position: "kitchen" },
        { code: "k-ring", quantity: 1, scope: "厨房与卫生间共用", position: "kitchen" },
        { code: "b-labor", quantity: 1, scope: "卫生间", position: "bathroom" },
        { code: "b-valve", quantity: 1, scope: "卫生间角阀", position: "bathroom" },
        { code: "trip", quantity: 1, scope: "整次上门" },
      ],
    });
    await act("quote.confirm", owner, { order: "split-repair", quote: quote.id, digest: quote.digest });
    await act("stock.adjust", desk, { area: "north", code: "k-ring", amount: 1, reason: "共用密封件到货" });
    await act("stock.adjust", desk, { area: "north", code: "b-valve", amount: 1, reason: "角阀到货" });
    await act("visit.schedule", desk, { id: "split-visit", order: "split-repair", shift: "split-shift",
      start: shiftStart, end: windowEnd });
    now = shiftStart + 60_000;
    await act("visit.begin", tech, { visit: "split-visit" });

    const proof = async (lineId: string, kinds: Array<"before" | "after" | "serial" | "worksheet">, prefix = "") => {
      const ids: string[] = [];
      for (const kind of kinds) {
        const id = prefix + lineId + "-" + kind;
        ids.push(id);
        await act("evidence.record", tech, { id, visit: "split-visit", lineId, kind,
          sha256: fingerprint(id), note: "合成凭证 " + id });
      }
      return ids;
    };
    const kLabor = await proof("k-labor", ["before", "after"]);
    await act("work.log", tech, { visit: "split-visit", lineId: "k-labor", quantity: 1, evidenceIds: kLabor, outcome: "厨房维修完成" });
    const kRing = await proof("k-ring", ["before", "after", "serial"]);
    await act("work.log", tech, { visit: "split-visit", lineId: "k-ring", quantity: 1, evidenceIds: kRing, outcome: "共用密封件安装" });
    const bLabor = await proof("b-labor", ["before", "after"]);
    await act("work.log", tech, { visit: "split-visit", lineId: "b-labor", quantity: 1, evidenceIds: bLabor, outcome: "卫生间施工完成待复查" });
    const bValve = await proof("b-valve", ["before", "after", "serial"]);
    await act("work.log", tech, { visit: "split-visit", lineId: "b-valve", quantity: 1, evidenceIds: bValve, outcome: "卫生间角阀安装" });
    await act("work.log", tech, { visit: "split-visit", lineId: "trip", quantity: 1, evidenceIds: [], outcome: "已整次上门" });
    const ticket1 = await act<{ digest: string }>("work.send", tech, { visit: "split-visit" });

    const boardBefore = await get("/orders/split-repair/positions", owner);
    assert.equal(boardBefore.positions.length, 2);
    assert.deepEqual(boardBefore.summary.pendingPositions, ["kitchen", "bathroom"]);

    // 共用材料明确领用：此刻扣库存，记录服务两个位置。
    now = shiftStart + 8 * 60_000;
    const issue = await act<{ id: string; stamp: { at: number } }>("material.issue", tech, {
      id: "split-ring-issue", visit: "split-visit", code: "k-ring", quantity: 1,
      position: "kitchen", sharedWith: ["bathroom"], note: "一件密封件两位置共用，到场领用",
    });
    assert.equal(issue.stamp.at, now);

    // 厨房签收：立即出账（人工+共用件+上门费=11000）并起保，工单仍开放。
    now = shiftStart + 12 * 60_000;
    const kitchenSign = await act<{ closed: boolean; orderOutcome: string; segment: { carriedTravel: boolean } }>(
      "work.position.confirm", owner, { visit: "split-visit", position: "kitchen", digest: ticket1.digest });
    assert.equal(kitchenSign.closed, false);
    assert.equal(kitchenSign.orderOutcome, "open");
    assert.equal(kitchenSign.segment.carriedTravel, true);
    const boardKitchen = await get("/orders/split-repair/positions", owner);
    const kitchenView = boardKitchen.positions.find((p: any) => p.id === "kitchen");
    assert.equal(kitchenView.status, "accepted");
    assert.equal(boardKitchen.travel.borneByPosition, "kitchen");
    assert.equal(boardKitchen.invoice.balance.due, 11_000);

    // 厨房应收立刻收款。
    await act("payment.record", finance, { invoice: "split-repair", id: "split-pay-kitchen", cents: 11_000, channel: "counter" });

    // 厨房后来对上门费提收费异议，认定减收 300 并退款。
    now = shiftStart + 18 * 60_000;
    await act("claim.open", owner, { order: "split-repair", id: "split-trip-claim", lineId: "trip",
      kind: "charge", issue: "上门费减免承诺需要复核", sha256: fingerprint("trip-note") });
    await act("claim.assess", reviewer, { claim: "split-trip-claim", remedy: "refund", cents: 300, note: "认定上门费减收300" });
    await act("claim.resolve", reviewer, { claim: "split-trip-claim", note: "已调整上门费" });
    await act("refund.record", finance, { invoice: "split-repair", id: "split-ref-trip", cents: 300 });

    // 卫生间单独退回，等待照片与复查。
    now = shiftStart + 22 * 60_000;
    const returned = await act<{ status: string }>("work.position.object", owner, {
      visit: "split-visit", position: "bathroom", digest: ticket1.digest,
      reason: "卫生间照片与复查结果未齐，暂不签字",
    });
    assert.equal(returned.status, "returned");
    const queue = await get("/desk/queue?stage=position-rework&limit=10", desk);
    assert.ok(queue.items.some((row: any) => row.order === "split-repair"));

    // 卫生间整改资料与新凭证。
    now = shiftStart + 30 * 60_000;
    const reworkAfterLabor = await proof("b-labor", ["after"], "rew-");
    const reworkAfterValve = await proof("b-valve", ["after"], "rew-");
    await act("evidence.record", tech, { id: "split-b-recheck", visit: "split-visit", lineId: "b-labor",
      kind: "worksheet", sha256: fingerprint("recheck"), note: "卫生间复查记录" });
    const rework = await act<{ rework: { id: string } }>("work.position.rework", tech, {
      visit: "split-visit", position: "bathroom", id: "split-bw-1",
      note: "补拍照片并完成复查",
      evidenceIds: [...reworkAfterLabor, ...reworkAfterValve, "split-b-recheck"],
    });
    assert.equal(rework.rework.id, "split-bw-1");
    await act("work.log", tech, { visit: "split-visit", lineId: "b-labor", quantity: 1,
      evidenceIds: ["b-labor-before", "b-labor-after", "rew-b-labor-after", "split-b-recheck"],
      outcome: "卫生间整改后复查合格" });
    await act("work.log", tech, { visit: "split-visit", lineId: "b-valve", quantity: 1,
      evidenceIds: ["b-valve-before", "b-valve-after", "b-valve-serial", "rew-b-valve-after"],
      outcome: "角阀整改后合格" });
    now = shiftStart + 38 * 60_000;
    const ticket2 = await act<{ digest: string }>("work.send", tech, { visit: "split-visit" });

    // 卫生间复签：第二段出账 10000，最后一处办完收拢工单。
    now = shiftStart + 45 * 60_000;
    const bathSign = await act<{ closed: boolean; orderOutcome: string }>("work.position.confirm", owner, {
      visit: "split-visit", position: "bathroom", digest: ticket2.digest,
    });
    assert.equal(bathSign.closed, true);
    assert.equal(bathSign.orderOutcome, "completed");
    await act("payment.record", finance, { invoice: "split-repair", id: "split-pay-bath", cents: 10_000, channel: "bank" });

    const finalBoard = await get("/orders/split-repair/positions", owner);
    assert.deepEqual(finalBoard.summary.acceptedPositions.sort(), ["bathroom", "kitchen"]);
    assert.equal(finalBoard.summary.reworkPositions.length, 0);
    assert.equal(finalBoard.invoice.originalCents, 21_000);
    assert.equal(finalBoard.invoice.balance.due, 0);
    const reconcileReport = await get("/reports/reconcile", desk);
    assert.deepEqual(reconcileReport.findings, []);
    const dossier = await get("/orders/split-repair/dossier", owner);
    assert.equal(dossier.mode, "positions");
    assert.equal(dossier.completion.versions.length, 2);

    const state = db.read().value;
    const ringMovements = state.warehouse.movements.filter(m => m.code === "k-ring");
    const ringDeductions = ringMovements.filter(m => m.amount < 0).length;
    const invoice = state.invoices["split-repair"]!;
    const kitchenSegment = invoice.segments.find((s: any) => s.position === "kitchen")!;
    const bathSegment = invoice.segments.find((s: any) => s.position === "bathroom")!;
    const kitchenCents = invoice.lines.filter((l: any) => kitchenSegment.lineIds.includes(l.id))
      .reduce((sum: number, l: any) => sum + l.cents, 0);
    const bathCents = invoice.lines.filter((l: any) => bathSegment.lineIds.includes(l.id))
      .reduce((sum: number, l: any) => sum + l.cents, 0);

    return {
      工单状态: state.orders["split-repair"]!.outcome,
      位置数量: finalBoard.positions.length,
      厨房签收段金额分: kitchenCents,
      卫生间复签段金额分: bathCents,
      账单原始合计分: invoice.originalCents,
      上门费承担位置: finalBoard.travel.borneByLabel,
      上门费认定冲减分: invoice.credits.reduce((sum: number, c: any) => c.lineId === "trip" ? sum + c.cents : sum, 0),
      共用密封件扣减次数: ringDeductions,
      起保明细数: finalBoard.summary.warranty.length,
      最终应收余额分: finalBoard.invoice.balance.due,
      对账发现数: reconcileReport.findings.length,
      完工单版本数: dossier.completion.versions.length,
    };
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
  }
}

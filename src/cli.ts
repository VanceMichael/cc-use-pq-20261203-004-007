import { once } from "node:events";
import { resolve } from "node:path";
import { demo } from "./demo.js";
import { demoSplit } from "./demo-split.js";
import { integer, requireRule } from "./domain/shared.js";
import { repairServer } from "./http/server.js";
import { Ledger } from "./persistence/database.js";
import { reconcile } from "./operations/reconcile.js";

async function main(argv: string[]): Promise<void> {
  const [mode, database, portText, ...extra] = argv;
  requireRule(extra.length === 0, "ARGS", "多余的命令参数", 400);
  if (mode === "demo" || mode === "demo-split") {
    requireRule(!database, "ARGS", "演示使用临时数据库，无需传入路径", 400);
    const result = mode === "demo" ? await demo() : await demoSplit();
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  requireRule(mode === "serve" || mode === "reconcile", "ARGS",
    "用法：serve [数据库] [端口]、reconcile 数据库、demo（整单流程）或 demo-split（多位置分签流程）", 400);
  if (mode === "reconcile") {
    const db = new Ledger(resolve(database ?? "repairs.sqlite"));
    try {
      const { revision, value } = db.read();
      const findings = reconcile(value);
      console.log(JSON.stringify({ revision, findings }, null, 2));
      process.exitCode = findings.length > 0 ? 1 : 0;
    } finally {
      db.close();
    }
    return;
  }
  const port = integer(Number(portText ?? 3030), "服务端口", 1, 65535);
  const db = new Ledger(resolve(database ?? "repairs.sqlite"));
  const server = repairServer(db);
  server.listen(port, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    db.close();
    throw error;
  }
  console.log("上门维修服务已启动：http://127.0.0.1:" + port);
  const close = () => server.close(error => {
    db.close();
    if (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  });
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

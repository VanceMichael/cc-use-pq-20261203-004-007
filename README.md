# 上门维修服务台账

这是一套面向维修网点的后台服务。客户可以确认含总价的报价、查询预约、核对施工凭据和发起售后。网点安排班次与用料，技师登记施工，财务记录实际收款和退款，审核员处理质保与收费异议。

## 运行

需要 Node.js 22.13 或以上版本。准备锁定的开发依赖后，可运行：

```sh
npm run build
npm test
npm run acceptance
npm run acceptance:split
npm start -- ./repairs.sqlite 3030
```

`npm run acceptance` 从报价办到退款，走整单确认链路；`npm run acceptance:split` 演示同一完工单按厨房、卫生间两个位置分签、退回整改与复签的完整链路。示例使用合成客户、地点和凭证摘要，退出后不保留数据。正式服务使用传入路径上的 SQLite 数据库，默认仅绑定回环网络。账务操作登记已有的收、退款凭单，不调用支付机构。

业务请求头由可信任的本机调用端提供。接入网点网关时，网关须根据已认证的身份填写并覆盖下述业务头。服务只在本机监听，网点网关应管理网络入口和认证。报价查询及健康探针无需业务头。

## 接口

写操作集中在 `POST /actions`。请求字段为 `kind`、`token`、`input`，可附带 `expected` 指定读到的台账版本。使用 `X-Repair-Actor` 和 `X-Repair-Role` 表示当前操作者。角色为 `desk`、`customer`、`technician`、`finance` 或 `reviewer`。命令字段及完整校验规则见 `src/http/inputs.ts`。

- 网点可发布价目、开单、发出报价、登记班次和库存，并安排、改动或取消尚未开始的预约。
- 客户可确认或拒绝报价、提出完工异议或确认完工；一次上门含多个明确位置时，可在同一份完工单上按位置签收或单独退回。报价和完工确认均要求传入当时收到的摘要。已有收款与异议不要求重复提交原始施工文件。
- 技师到场后按已确认报价项目登记实作数量和必要凭证，再发出完工单。凭证保存外部文件的摘要、类型和文字说明，网点负责保存文件本体。现场没用到的材料填写零数量，结算时只计实际用量。
- 多位置分签时，`quote.issue` 可带 `positions: [{ id, label }]`，每条报价选择用 `position` 引用位置编号；上门费（`kind: "travel"`）是整次上门费用，可不挂位置，系统把它随**第一个被签收的位置**出账，之后任何位置复签都不会再次收取。未声明位置的旧报价自动归到默认位置 `site`，仍走原整单语义。
- 分签写操作：`work.position.confirm`（入参 `visit`、`position`、`digest`）按位置签收；`work.position.object`（再加 `reason`）单独退回该位置；`work.position.rework`（入参 `visit`、`position`、`id`、`note`、`evidenceIds?`）由技师为退回位置登记独立整改资料。为兼容不同调用端，另提供等价别名 `work.sign`、`work.return`、`work.rework`（位置字段也接受 `positionId` 或 `location`）。进入分签台账后，旧的整单 `work.confirm` / `work.object` 会以 `POSITION_SPLIT` 拒绝，避免旧完工单整体状态覆盖已签位置。
- 材料可由技师用 `material.issue`（别名 `stock.issue`，入参 `id`、`visit`、`code`、`quantity`、`position`、`sharedWith?`、`note?`）明确登记实际领用时间：登记即在同一事务内扣减库存并写流水，记录该件材料服务的位置。一件材料被两个位置共用时只扣一次；位置签收结算只补扣“确认数量超出已领用/已结算”的差额，退回位置整改后复签不会重复扣库存。
- 每个位置签收即向同一张工单账单追加该位置的明细段（`Invoice.segments` 中 `kind: "position"`），每条账单明细带 `billedAt`，质保自该位置签收时刻起算，该段立即进入应收并可登记收款；退回位置不出账。全部报价位置均签收后，系统才把预约置为完成、关闭库存预留并收拢工单为 `completed`。已签收位置的施工记录与凭证锁定（`POSITION_FROZEN`），整改只针对退回位置；每次退回的原因、所针对的完工单摘要、整改资料与全部历史完工单版本、旧凭证均追加保留可回查。
- `GET /orders/{id}/positions`（客户限本人，技师限被派预约，网点/财务/审核员可查）返回位置看板：每位置的状态（`pending`/`accepted`/`returned`）、采用的报价单价与数量、各版本实际用料与凭证、签收段金额与质保到期时间、退回原因与整改轮次、共用材料领用记录、上门费由哪个位置承担及其收费异议/认定/冲减，以及 `summary.acceptedPositions`、`summary.pendingPositions`、`summary.reworkPositions`、`summary.payableLines`、`summary.warranty`。`GET /orders/{id}` 与 `/orders/{id}/dossier` 也附带同一位置看板（凭据包在分签模式返回 `mode: "positions"`）。
- 客户可就已出账的位置明细（含由某位置承担的上门费）发起 `claim.open`（`kind: "charge"` 或 `"warranty"`），不必等所有位置办完；审核员认定与冲减、财务收退款沿用原有凭单与账单规则。工作台新增 `partial-signoff`（部分位置已签）与 `position-rework`（存在退回待整改）阶段，`GET /reports/reconcile` 对分签账单段、位置签收记录、版本替换与库存扣减保持同一套对账校验。
- 客户可就已出账的项目发起售后。审核员可记录价格冲减认定或质保复查建议。财务按可收或应退金额登记凭单；质保按原完工账单明细的期限判断。
- `GET /prices/{category}` 查询当前价目。`GET /orders/{id}`、`/orders/{id}/windows`、`/orders/{id}/history`、`/orders/{id}/positions` 和 `/orders/{id}/dossier` 查看工单、可约时段、操作历史、分位置签收看板与完工凭据包。
- `GET /stock/{area}/{code}` 查看实物、预留和流水。`GET /roster/{area}` 查看所选区间的班次和占用。`GET /desk/queue` 查看待处理工单，可选 `stage` 筛选。
- `GET /reports/cash` 按期间查询原始出账、价款冲减、实收和实退。`GET /reports/reconcile` 核对订单、预约、库存、凭证和账单引用。期间和预约窗口均使用以毫秒计的时间戳和左闭右开区间，常用查询参数为 `start` 和 `end`。

同一角色和操作者重试写请求时，沿用同一个 `token` 与输入会读回原回执，改变动作或输入会被拒绝。报价、预约预留、账务写操作和审计记录在同一事务内落盘。账单使用整数分和独立凭单，已出原账单由冲减额和实际退款解释后续变化。

# Pi Agent 处理流程精简：设计说明

日期：2026-12-08
范围：`apps/pi-agent`（主要）、`apps/admin-api` 与 `apps/admin-web`（删旧接口、显示结束原因）、`apps/ingress` 与 `packages/*`（删旧代码）、`deploy/`（删旧兼容与一次性脚本）、`docs/spec.md`、`README.md`

## 1. 为什么做

负责人的要求：「代码要简洁明确，流程明了」。在可选的两种方向（只改结构、行为完全不变 / 同时简化流程本身）里，负责人选了**简化流程**：合并重复的检查、去掉多余的分支，少数边界情况的行为可以变，但每一处都由负责人拍板。第 5 节的 12 项是负责人 2026-12-08 逐项确认过的全部行为改动（全部按推荐；第 5.12 节是审阅后补充确认的）。

现状的主要问题：

- 处理一张工单的完整流程写在 `apps/pi-agent/src/worker.ts` 的 `processJob` 里，约 750 行，而且是 `main()` 里面的闭包。里面又嵌了 6 个小函数，十几个可变变量（`stopReason`、`stopDetails`、`latestDetails`、`deliveryPlan`、`lastReadSeq`、`prewarm*`……）在这些函数之间共享。前置检查、处理中监控、最终复核、投递、收尾交织在一起。
- "写运行记录 + 标记任务结束"这一对操作手写了十来遍，有的结束路径写了记录，有的没写。
- 因为 `processJob` 无法导入，`worker-lifecycle.test.ts` 用字符串标记把源码切出来再 `new Function` 执行（`worker-lifecycle.test.ts:40`），`worker-steer.test.ts` 同理。
- 同一件事有两套实现（两套"重新排队"、两次同样的投递围栏检查、两种频率的处理中监控）。
- 旧设计（Greenfield：Python Harness + 每次运行一个沙箱）的代码大量残留：合约模块、只被测试使用的仓储类、没人调用的后台接口、每次部署都会跑的一次性迁移脚本。
- 配置散落在 `worker.ts` 顶部；代码里写着指向个人域名的默认地址和已废弃的变量名。

## 2. 目标、不做的事、要避免的事

目标

1. 读 `apps/pi-agent` 的客户工单流程，能从上到下看出步骤：检查 → 读工单 → 调查 → 最终复核 → 投递 → 收尾。每一步显式接收输入、返回结果，不靠共享可变变量传递状态。
2. 所有"任务结束"走同一个收尾函数。
3. 测试像普通模块一样导入被测代码，不再切源码。
4. 第 5 节 12 项行为改动全部落实；除此之外行为不变。
5. 删除第 7 节列出的旧代码；Worker 配置集中到一处。
6. `docs/spec.md`、`README.md` 与改后的行为一致。

不做

- `agent.ts`（`runPiSupportAgent`）、`openconnector.ts` 内部的结构整理：下一轮单独做，只动结构不改行为。本轮只改 `agent.ts` 与 Worker 之间的最终复核接口（第 6.3 节）。
- 管理后台界面重做，以及界面上不生效的设置（运行模式、安全设置、技能页保存不到 Agent）：属于界面那一轮。本轮对后台只做两件事：删掉没人调用的旧接口及其前端调用代码；把结束原因代码翻译成中文显示（第 5.7 节）。
- Ingress 的准入规则（包括 `MENTION_TRIGGERS` 里的 `@david yang`）、提示词与 Skills 内容、数据库表结构（不写迁移，第 5.11 节）。
- 引入新依赖或新的持久化组件。

要避免（出现即视为失败）

- 第 5 节以外的任何行为改动，包括"顺手"的改动。发现需要改的，记下来报告，不要做。（唯一例外见第 8 节第 1 条：核实后若是现有代码与 `docs/spec.md` 不符的缺陷，修正到与 spec 一致并在交付时说明。）
- 任何今天会被拦下的公开回复，改后能发出去。投递前锁内复核、"每条已知未答复消息都必须在草稿里"、已转人工/已分配/状态不符即停，这些保证一条都不能弱化。
- 为了让重构通过而删减测试覆盖。现有测试覆盖的守卫行为，改后必须仍有测试覆盖（行为按第 5 节改了的，测试随之改）。
- 新造大而全的 `utils`、基类或框架式抽象。

## 3. 考虑过的做法

| 做法 | 取舍 | 结论 |
|---|---|---|
| A. 按职责拆文件：启动与取任务、客户工单流程、内部备注流程、处理中监控、判定（纯函数）、统一收尾。依赖通过一个显式的 `deps` 对象传入 | 改动集中在 `apps/pi-agent`；流程可从上到下读；判定逻辑可脱离数据库单测；测试能正常导入 | **采用**（负责人把"怎么做"交给了我，这是我的决定） |
| B. 把任务建模成显式状态机（状态 + 转移表） | 形式上最严谨，但和现有代码风格差得远，读起来反而要先学一套表；本项目分支多但不复杂到需要它 | 不采用 |
| C. 只在 `worker.ts` 内重排成命名函数 | 改动最小，但文件仍约 1200 行，测试仍要切源码，共享变量问题只是挪了位置 | 不采用 |

## 4. 新结构

文件名和边界是建议，实现者可以调整，但必须满足第 2 节的目标与第 4.1–4.6 节描述的职责划分。

```text
apps/pi-agent/src/
  config.ts              读取并校验全部环境变量 → WorkerConfig（第 5.8 节）
  worker.ts              启动、健康检查、取任务循环、投递对账循环、停机。不含任何单个任务的逻辑
  jobs/
    customer-job.ts      runCustomerJob(job, deps)：客户工单流程，从上到下即步骤
    mention-job.ts       runMentionJob(job, deps)：@agent 内部备注流程
    run-monitor.ts       处理中监控（每 5 秒）+ 把新消息送进会话
    decisions.ts         纯函数：开跑前判定、停止原因、最终复核判定
    finish.ts            统一收尾：写运行记录 + 结束任务
    successor.ts         或并入 job-queue.ts：唯一的"保证有后续任务"实现（第 5.3 节）
  relay-prewarm.ts       Browser Relay 预热的开启与释放（现在散在 processJob 里的 4 个变量）
```

`deps` 至少包含：数据库连接池、`WorkerConfig`、OpenConnector 服务配置与工具列表、读工单函数、Relay 发送函数、飞书告警函数、当前时间。测试传假实现。

### 4.1 `worker.ts`

只做：加载配置、建连接池、健康检查 HTTP、发现 OpenConnector 只读工具、启动工具目录刷新、启动排队提醒与转人工循环、按并发上限取任务并按 `job.is_operator_mention` 分派给 `runMentionJob` / `runCustomerJob`、每 1.5 秒做一次公开投递对账（现有 `reconcilePublicDelivery` 原样搬出）、收到 SIGINT/SIGTERM 时中止进行中的任务并等待收尾。目标约 200 行以内。

区分内部备注任务**只看 `case_jobs.is_operator_mention`**。迁移 `0012_message_coverage.py` 已把存量内部备注任务回填为 `TRUE`，现在额外检查 `event_id` / `expected_event_id` 是否以 `mention:` 开头属于冗余。

### 4.2 客户工单流程 `runCustomerJob`

读起来应当是下面这串步骤（每步是一个命名函数或一段短代码，返回值决定是否继续）：

1. **租约心跳**：每 60 秒续约（现有逻辑）。
2. **开跑前判定**（顺序保持现状，第 5.5 节删掉的那一步除外）：
   1. `ticket_states.human_cancelled_at` 已设置 → 结束为 `cancelled / human_takeover`（飞书提醒与 30 分钟冷却保持现状）。
   2. 读工单（带消息覆盖信息），记录人工已答复的消息。
   3. 对话里有转人工请求 → 记录转人工（`recordWorkerHandoff`）→ 结束为 `cancelled / human_request`；记录转人工时租约已丢则直接退出，不写任何东西。
   4. 历史还没跟上（现有三条判断：已知未答复消息在历史里看不到；读的过程中又有新准入；有无标识的待处理消息而工单看起来已答复）→ 推迟（`deferUnconfirmedConversation`）；推迟被拒 → 结束为 `cancelled / customer_conversation_snapshot_unconfirmed`。三条判断语义不变，放进 `decisions.ts` 并各自命名。
   5. 最新消息已被答复 → 结束为 `cancelled / customer_message_already_answered`。
   6. 没有需要答复的消息 → 结束为 `awaiting_customer`。
   7. 指派与状态：读不到 → 推迟 `waiting_for_ticket_state`；已分配给人 / 状态不是 new、open → 结束为 `cancelled / ticket_assigned_to_human` 或 `ticket_status_ineligible`。
3. **准备模型**：读模型配置、端点额度冷却检查（`prepareModelEndpoint`，未就绪则直接退出，现状）、开启 Relay 预热、读工具目录摘要、读调查断点。
4. **调查**：调用 `runPiSupportAgent`，同时运行处理中监控（第 5.1 节），并把最终复核函数交给它（第 6.3 节）。
5. **处理调查结果**：
   - 被中止且监控给出了停止原因 → 按停止原因结束（第 4.4 节）。这条规则同样适用于 Agent 正常返回之后、调用 Relay 之前的任何时刻（第 5.12 节）。
   - 被中止但没有停止原因（停机）→ 第 5.2 节。
   - 模型单回合超时且是第 1 次尝试 → 释放租约立即重试（现状）。
   - 模型额度不足（HTTP 402）→ 端点冷却、按现状告警、退出（任务保留）。
   - 其他异常 → 结束为 `failed`，发失败告警（现状）。
   - 最终复核结果为停止 → 按停止原因结束；为"需修订"（修订次数用尽）→ 保证有后续任务（第 5.3 节）后结束为 `cancelled / customer_conversation_changed_during_processing`。
6. **投递**：`deliverWithCustomerCoverage`（第 5.4 节），按返回结果结束：
   - `delivered` → 结束为 `completed`（运行记录带投递信息，现状）。
   - `uncertain` → 现状（投递事务内已写任务状态与记录，Worker 补写带轨迹的记录）。
   - `already_sent` → `completePreviouslySentPublicJob`（保留，见第 5.5 节）。
   - `blocked` → 推迟 `waiting_for_public_delivery_confirmation`；推迟被拒则结束为 `cancelled / customer_delivery_superseded`（现状）。
   - `new_customer_message` / `already_covered` → 保证有后续任务（第 5.3 节）后结束为 `cancelled / customer_conversation_changed_before_delivery` 或 `customer_coverage_changed_before_delivery`。
   - `unidentified_messages` → `cancelled / customer_message_identity_unconfirmed`；`superseded` → `cancelled / customer_delivery_superseded`。
7. **清理**（`finally`）：停监控、停心跳、释放 Relay 预热。

### 4.3 内部备注流程 `runMentionJob`

1. 从 `events.payload.body` 读操作员指令；读不到或为空 → 失败（fail closed，现状）。
2. 读工单（不带覆盖信息，不记录人工已答复消息）。
3. 组装模型输入：操作员指令 + 客户最新消息（措辞见第 5.7 节）。
4. 调用 `runPiSupportAgent`（`publicReplyAllowed: false`，无监控、无最终复核、无断点、无 Relay 预热，均为现状）。
5. 写内部备注（`deliverInternalDraft`）→ 结束为 `completed`；异常 → `failed` + 失败告警。

内部备注任务不做开跑前判定（现状：它绕过所有客户侧守卫）。现在它读工单时还会顺带查一次指派/状态，结果从未使用；拆分后不再查。

### 4.4 统一收尾 `finish`

`finish(job, { status, reason?, trace?, delivery?, internalDraft? })`：

- 先 upsert `run_records`（现有 `recordJobOutcome` 的 SQL 与"已发送的记录不被覆盖"条件保持不变），再把 `case_jobs` 更新为终态（现有 `finishJob` 的 SQL 与租约条件保持不变）。
- 终态：`completed`、`cancelled`、`failed`、`awaiting_customer`。
- 不调用 `finish` 的情况（任务没有结束）：推迟（等历史 / 等指派状态 / 等投递确认 / 转人工恢复点变化）、模型额度暂停、超时重试、租约已丢（别的进程在处理）。
- 停止原因为 `ticket_assigned_to_human` / `ticket_status_ineligible` 且已有草稿时，把草稿作为 `internalDraft` 留在记录里（现状）。
- 需要后续任务的结束（`customer_message_already_answered`、`processing_interrupted`、修订用尽、投递前对话变化）：**先**保证有后续任务（第 5.3 节，带租约校验，此时任务仍是 `running`），**再**调用 `finish`。建后续任务抛出异常时，任务结束为 `failed` 并发标准失败告警。（现状是先结束、后建且忽略错误；顺序调整是第 11 节第 1 条的决定。）
- Worker 流程之外、由 SQL 直接结束任务的地方也写运行记录，见第 5.6 节。

### 4.5 处理中监控 `run-monitor.ts`

见第 5.1 节。它只负责：发现应当停止的情况 → 记下停止原因并中止；发现新的可读客户消息 → 推入 `CustomerUpdateChannel`。它和最终复核的远程读取串行执行，不重叠（现状）。

### 4.6 Relay 预热 `relay-prewarm.ts`

把 `startPrewarm` / `releasePrewarm` 与相关状态收进一个小对象。行为不变：只在客户任务、开关开启且 Relay 地址和密钥齐全时预热；同一工单还有别的进行中任务时不释放；Relay 确认发送成功后不再释放（Relay 自己会关标签页）。

## 5. 行为改动（负责人 2026-12-08 已逐项确认，全部按推荐）

### 5.1 处理中监控合并为每 5 秒一次

- 现在：每 1 秒查一次数据库 `human_cancelled_at`；每第 5 秒再做远程检查（先查数据库里的消息覆盖，没有新消息时只读工单元数据判断指派/状态，有变化时完整重读并送入新消息）。
- 改成：每 5 秒一次，按顺序：查 `human_cancelled_at` → 查消息覆盖 → （安静时）读元数据判断指派/状态 → （有变化时）完整重读、判断停止、送入新消息。一次检查没跑完时，下一次跳过（现状）。
- 会变：客户发 `human` 后，模型最多晚约 4 秒停下。这段时间回复发不出去：投递许可在工单锁内检查 `human_cancelled_at`。
- 实现注意：监控只在客户任务里运行；中止后不再检查（现状）。

### 5.2 停机打断时不再重读工单

- 现在：任务被中止且没有停止原因时（实际只有停机），重读 Zendesk，再分三种情况：对话里有转人工请求 → 记录转人工；对话变了 → 带着看到的消息重新排队；否则 → 记为中断并保证有后续任务。
- 改成：一律结束为 `cancelled / processing_interrupted`，并保证有后续任务（第 5.3 节，不带"看到的消息"）。重启后的后续任务做全部开跑前检查。
- 会变：部署期间恰好到达的转人工请求，由重启后的后续任务处理，晚几十秒。
- 保持不变：有停止原因的中止（转人工、已转人工、已分配、状态不符、消息已被答复等）照现状处理。

### 5.3 两套"重新排队"合并为一套

- 现在：
  - `requeueLatestConversation`：在工单锁内检查源任务仍在运行、租约与代次未变、未转人工；把 Worker 看到的消息记为待答复；如果已有排队的客户任务，把它推后 10 秒（合并）；否则无论数据库里有没有待答复消息都新建后续任务。失败时 Worker 单独发一条低优先级飞书提醒，任务仍记为"已取消"，原因后面拼上"（重新排队失败：…）"。
  - `requeuePendingCustomerMessages` / `ensurePendingSuccessor`：只有数据库里有未答复消息、且没有其他排队或进行中的客户任务时才新建后续任务。投递确认（`confirmPublicDelivery`）内部也用它。
- 改成：一个函数，在工单锁内：
  1. 工单已转人工 → 不建，返回。
  2. 调用方要求租约校验（Worker 在任务进行中调用时）且源任务已不在本进程手里（状态、租约、尝试次数或代次变了）→ 不建，返回。投递确认调用时不做租约校验（现状：确认可以发生在租约结束后）。
  3. 调用方给了"看到的消息"→ 把其中有标识的记为待答复（现有 `recordObservedCustomer`）。
  4. 没有未答复消息 → 不建，返回。
  5. 已有排队的客户任务 → 把它推后到至少 10 秒后（合并），返回它。
  6. 有其他进行中的客户任务 → 不建，返回。
  7. 否则新建后续任务，10 秒后可取，`expected_event_id` 为第一条未答复消息的标识。
- 失败时抛出异常，任务走统一的失败处理（结束为 `failed` + 标准失败告警）。删除低优先级"重新排队失败"提醒和原因后缀。
- 会变：
  - 重新排队失败（只在数据库出错时发生）的任务显示为"失败"，飞书少一种提醒。
  - 被拦截后，如果看到的消息都没有标识、数据库里也没有未答复消息，不再新建后续任务（Ingress 准入该消息时会建任务）。
- 调用方：修订次数用尽、投递围栏返回 `new_customer_message` / `already_covered`（带看到的消息）；停机中断、`customer_message_already_answered`（不带）；`confirmPublicDelivery`（不带，不校验租约）。
- Worker 调用方一律在结束任务**之前**调用（第 4.4 节）；第 6 步判断"其他进行中的客户任务"时排除源任务自身（现有 `ensurePendingSuccessor` 的做法）。

### 5.4 投递许可从两次事务合成一次

- 现在：事务 1 在工单锁内做围栏检查（工单未转人工、本进程仍持有租约且未过期、草稿覆盖全部已知未答复消息、草稿里的消息没被别人答复），查已有投递，写入 `reserved`；事务 2 再做一遍同样的围栏检查，把 `reserved` 改成 `pending`。两次之间没有任何外部调用。之后才调用 Relay。
- 改成：一次事务：围栏检查 → 查已有投递（已发送 → `already_sent`，有未决投递 → `blocked`）→ 直接写入 `pending`（`started_at`、`next_check_at` 同现在事务 2 的取值）。冲突处理保持 `ON CONFLICT (job_id) … WHERE status IN ('reserved', 'abandoned')`，以兼容存量 `reserved` 行。提交后若任务已被中止，仍把许可改为 `abandoned` 并返回 `superseded`（现状）。
- 会变：新数据不再出现 `reserved`。数据库约束不改，旧的 `reserved` 行照旧可被同一任务复用。客户侧无变化。
- 回滚兼容：旧版本代码能正常处理直接写入的 `pending`。

### 5.5 删除任务开始时的"已发送就补成完成"检查

- 现在：每个客户任务开始时先调用 `completePreviouslySentPublicJob`，用于"人工重试一个已经发出回复的任务"。
- 改成：删除这次调用。后台重试接口（`api_v2.py` `retry_job`）已经拒绝重试该任务已发送或有未决投递的情况；投递时查已有投递的检查仍在。投递返回 `already_sent` 时仍调用该函数（保留函数本身）。
- 会变：目前没有已知路径受影响。

### 5.6 每个结束的任务都写运行记录

- 现在：只有部分结束路径写 `run_records`（例如已分配给人、等客户、发送、失败、处理中停止）；另一些不写（例如开跑前发现已转人工、消息已被答复、对话快照无法确认、记录转人工后取消），后台看不到这些任务。
- 改成：所有终态都经过 `finish`（第 4.4 节），都写记录。
- Worker 流程之外由 SQL 直接结束任务的地方，在同一事务里补写运行记录（状态与原因，没有轨迹）：
  - `claimNextJob`：重试次数用尽的过期任务结束为 `failed / lease_expired_max_attempts_exceeded`。
  - `endpoint-cooldown.ts`：模型额度暂停时取消任务（`human_takeover`、`stale_ticket_generation`、并入后续任务等原因），包括它顺带取消的其他排队任务。
  - 不新增告警，只补记录。（第 11 节第 2 条的决定。）
- 会变：后台工单列表会多出一些"已取消"的行（例如"消息已被答复"），也会出现以前看不到的"重试次数用尽"失败。后台本轮不加新筛选；界面那一轮按状态筛选即可。

### 5.7 结束原因统一为英文代码，后台翻译显示

- 现在：持久化的原因（`case_jobs.dead_letter_reason`、`run_records.outcome.error`、转人工事件 payload 里的 `reason`）有英文代码，也有中文长句：
  - `模式 B 人工优先保护：该工单此前已转人工客服，AI 坚决不介入。`
  - `客户请求人工支持，已停止自动回复。`
  - `模式 B 人工优先保护：处理中检测到客户转人工诉求，旧答复已拦截并移交人工。`
  - `模式 B 人工优先保护：推理中途检测到客户转人工诉求，旧答复已即时打断并移交人工。`（第 5.2 节删除该路径）
  - `…（重新排队失败：…）` 后缀（第 5.3 节删除）
- 改成：持久化的原因一律用固定代码：现有代码保留原名，中文长句分别替换为 `human_takeover`（已转人工）与 `human_request`（客户请求转人工）。`failed` 的原因仍是异常文本（异常不是代码）。
- 飞书告警正文保持中文句子（给人看的），不受影响。
- 内部备注任务的模型输入：去掉写死的 `[来自人工座席内部备注 @David Yang 的直接指令]`，改为中性的英文标签（例如 `Instruction from a support colleague's internal note:` 与 `Latest customer message:`），内容与结构不变。`worker.ts` 中提到 `@David Yang` 的注释一并删除。Ingress 的触发词不变。
- 后台：
  - `admin-web` 增加"原因代码 → 中文 / 英文"对照，在工单详情显示原因的地方使用；不认识的值原样显示。对照表覆盖 Worker 写入的全部代码（实现者从代码中整理完整清单）。
  - `admin-api`（`api_v2.py` 约 725 行）在原因为空时编造说明：已取消的任务显示"【模式 B 人工优先保护已生效】……（如 David Yang）……"，已完成但没有回复的显示"工单已由系统处理完毕……"。删除这两处编造，原因为空就不显示。
- 会变：新记录的原因文字变了；旧记录原样显示。

### 5.8 配置集中，去掉代码里的默认地址与旧变量名

- 现在：环境变量在 `worker.ts` 顶部和 `ticket-context-settings.ts` 里分散读取；凭据文件依次尝试 `/app/credentials.env`、`./credentials.env`、`../credentials.env`、`../../credentials.env`；Relay 与 OpenConnector 地址在代码里有指向个人域名的默认值；OpenConnector 令牌还兼容 `OPENCONNECTOR_RUNTIME_TOKEN`、`OOMOL_CONNECT_RUNTIME_TOKEN`。
- 改成：`config.ts` 统一读取并校验，返回带类型的 `WorkerConfig`，其他模块不再直接读 `process.env`。
  - 加载顺序：若 `/app/credentials.env` 存在，加载并覆盖已有值（与现状一致，可用 dotenv 的 override 选项替代手写解析器）；本地开发用 `.env`（dotenv 默认行为）。不再搜索其他路径。
  - 必填（缺任一项启动即报错并退出，错误信息列出全部缺失项）：`DATABASE_URL`、`CASEWORK_OPENCONNECTOR_MCP_URL`、`CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME`、`CASEWORK_BROWSER_RELAY_URL`、`CASEWORK_BROWSER_RELAY_API_KEY`、`ZENDESK_BASE_URL`、`ZENDESK_EMAIL`、`ZENDESK_API_TOKEN`。
  - 可选（默认值同现状）：`SERVICE_PORT`（8102）、`CASEWORK_WORKER_CONCURRENCY`（2）、`CASEWORK_BROWSER_RELAY_PREWARM_ENABLED`（true）、`CASEWORK_HUMAN_HANDOFF_TAG`（`human_requested`）、`FEISHU_WEBHOOK_URL`（空 = 告警关闭，启动时打印警告，现状）、`CASEWORK_AUTOMATION_AUTHOR_IDS`（空）。
  - `DATABASE_URL` 去掉 `postgresql+驱动://` 前缀的转换保留（与 Python 服务共用同一变量）。值两端的引号与空白照现状去掉。
  - 删除旧令牌变量名的兼容；`scripts/smoke-openconnector.mjs`、`scripts/evaluate-investigation.mjs` 里的同类兼容一并删除。
  - 默认地址只保留在部署文件（`deploy/compose.release.yaml`、`deploy/compose.yaml`）里，部署文件不改。
- 实现前核实：上面每个必填项在生产环境都有来源（`compose.release.yaml` 环境变量、`prepare_runtime.py` 生成的 `runtime.env` 或挂载的 `credentials.env`）。目前看到 Relay 密钥由 `prepare_runtime.py` 从 `ZENDESK_BROWSER_RELAY_API_KEY` 生成且为必填。若有任一项生产环境确实没有，停下来报告，不要改成可选。
- 会变：直接用 `node` 在本地跑 Worker 时要自己设置这些变量；`deploy/compose.yaml` 的本地栈已有占位值，不受影响；生产不受影响。

### 5.9 回滚脚本不再支持回到旧队列结构的版本

- 现在：`rollback-production.sh` 在 `previous-release.env` 缺少 `CASEWORK_RELEASE_QUEUE_LAYOUT` 时按 `legacy` 处理，走额外的检查并创建兼容索引；`deploy-production.sh` 每次以 `legacy_queue=false` 运行 `production-queue-layout.sql`，用于在"曾回滚到旧版本"后恢复新队列结构。2026-11-24 之后的部署都记录为 `operator_mentions`。
- 改成：只支持 `operator_mentions`；变量缺失或为其他值时拒绝回滚并说明原因。删除 `production-queue-layout.sql`、`production-rollback-check.sql` 中的 `legacy_queue` 分支、`deploy-production.sh` 中运行 `production-queue-layout.sql` 的那一步。
- 实现注意：删除前确认 `legacy_queue=false` 分支在生产上已无事可做（兼容索引 `casework_deploy_legacy_queued_ticket` 不存在）。无法确认时，保留该步骤中"若存在则修正并删除兼容索引"的部分，并在交付时说明。
- 会变：无法再一键回滚到 2026-11-24 之前的版本。

### 5.10 删除旧设计遗留、生产不用的代码

清单见第 7 节。原则：只删经核实没有生产引用的代码；生产行为不变，除了：

- `deploy-production.sh` 不再运行 `migrate_legacy_model_config.py`（一次性导入，已有标记文件保护，产物 Worker 不读）。
- 后台 `/api/traces` 读 `outbox_messages` 的后备分支保留（旧运行的回复正文和投递状态只存在那里，是真实的历史数据），只删除其中编造的 `total_duration_ms: 420`：投递信息只来自 outbox 时，只显示状态、不显示用时。该后备分支随第 5.11 节的表一起在后续迁移中删除。（第 11 节第 3 条的决定。）

### 5.11 没人读写的表与字段本轮不删

- 保留：`run_events`、`outbox_messages` 两张表；`run_records` 中的 `todo_*`、`subagents`、`subagent_tasks`、`evidence_*`、`context_checkpoint`、`sandbox_lifecycle`、`telemetry_version`；`case_jobs` 的 `model_digest`、`skill_digest`、`tool_digest`、`root_model_config_id`、`child_model_config_ids`（均为 NOT NULL，Ingress 继续照现状写入）。
- 原因：现在删，回滚到上一个版本时表结构对不上（回滚脚本会比对 schema head）。本轮只删读写它们的死代码。
- 在 `docs/spec.md` 的 Persistence 一节注明这些表与字段已停用、计划在后续迁移中删除。

### 5.12 复核通过后、发送之前被监控叫停，按停止原因处理

这一条是审阅后补充、负责人 2026-12-08 确认的（按推荐）。

- 现在：Agent 正常返回（最终复核已通过）之后，到调用 Relay 之前（等断点写完、申请投递许可），监控仍在运行。它若在这段时间里中止任务，Worker 忽略停止原因：Agent 返回后发现已中止，一律记为 `processing_interrupted` 并建后续任务（`worker.ts` 约 1077 行）；投递许可因中止返回 `superseded` 时，记为 `customer_delivery_superseded`。
- 改成：只要监控给出了停止原因，不论发生在调查中途还是这段时间，都按停止原因结束：`human_request` 立即记录转人工（打标签、飞书、回复客户由转人工循环完成）；`ticket_assigned_to_human` / `ticket_status_ineligible` 把草稿留在记录里；`human_takeover`、`customer_message_already_answered` 等照第 4.4 节处理。没有停止原因的中止仍按第 5.2 节处理。
- 会变：这段时间里出现的转人工请求立即处理，不用等后续任务；已分配给人时草稿会留在记录里。两种做法下回复都不会发出。

## 6. 不改行为的结构整理

### 6.1 拆分与依赖注入

见第 4 节。`worker-lifecycle.test.ts`、`worker-steer.test.ts` 改为直接导入 `jobs/*` 并传入假依赖；删除切源码的辅助函数。

### 6.2 判定逻辑纯函数化

`decisions.ts` 里放不碰数据库、不发请求的判定：开跑前判定（第 4.2 节第 2 步中可纯化的部分）、停止原因（转人工请求 / 已分配 / 状态不符）、最终复核判定（第 6.3 节）。它们是本次重构的主要单测对象。

### 6.3 最终复核以返回值交付

- 现在：最终复核函数是 `processJob` 里的闭包，执行时顺带改写外层变量 `deliveryPlan`、`lastReadSeq`、`stopReason`、`stopDetails`；Agent 结束后，Worker 再比对 `deliveryPlan.consumedKey` 与 Agent 返回的已读消息，不一致时再做一次最终复核。
- 改成：最终复核返回 `{ action: 'deliver', plan }` / `{ action: 'revise' }` / `{ action: 'stop', reason }`，其中 `plan` 是投递所需的消息与起始序号。`runPiSupportAgent` 把最后一次复核的结果原样放进返回值；Worker 直接用其中的 `plan` 投递，不再保留"再做一次复核"的后备分支（按现有 `agent.ts` 逻辑，客户任务每次正常返回都已完成复核，该分支不可达）。
- `agent.ts` 只改这个接口及其类型，不做其他整理。打招呼直接回复的快捷路径同样返回复核结果（现状它已调用复核）。
- 停止原因带来的详细工单信息（转人工时需要的客户消息、恢复点）也随结果返回，不再通过外层变量。

## 7. 删除清单（第 5.10 节）

实现者删除前逐项再用 `git grep` 确认无生产引用；发现有引用的，保留并报告。

**`packages/contracts`**
- 删除 `sandbox`、`subagent`、`todo`、`session`、`tool`、`evidence`、`event`、`job`、`ticket` 模块，以及只被 `RunTelemetryRepository` 使用的 `outcome`、`telemetry`。
- `runtime`：只保留 Ingress 计算摘要用到的 `ModelBinding`、`ChildModelBinding` 和两个摘要函数；删除 `RuntimeBootstrap`。
- 同步更新 `__init__.py`。

**`packages/persistence`**
- 删除只被测试使用的：`OutboxRepository`、`OutboxDraft`/`OutboxStatus`、`RunTelemetryRepository`、`CaseworkPersistence`、`JobRepository.get/claim_next/heartbeat/transition/retry/finish`、`TicketRepository.current_generation`。
- 删除无人使用的：`MissingConfigSnapshotError`、`ACTIVE_JOB_STATUSES`、`session_transaction`、`db.session_scope`。
- `HumanCancelRepository.apply` 里标记 `outbox_messages` 为 fenced 的部分删除。
- ORM 模型（表与字段定义）保留（第 5.11 节）。代码里状态列表中的 `sandbox_creating`、`finalizing` 删除；数据库约束不改。

**`apps/admin-api`**
- 删除接口：`/api/config/sandbox-policy`、`/api/runs`、`/api/runs/{id}`、`/api/registry`、`/api/registry/tools/{id}/test`、`/api/overview`、`/api/system/mesh-health`、`/api/model-catalog`、`/api/model-credentials`；以及只服务于它们的 `tool_probes.py`、`fixed_sandbox_policy`、sandbox/subagent 读模型、`model_credentials.py`。
- `/api/traces` 删除 outbox 后备分支里编造的 `total_duration_ms: 420`，后备分支本身保留（第 5.10 节）。
- 合并重复的 `_credential_value`（约 299 行）与 `_resolve_credential`（约 1142 行）。
- 保留：`GET /api/deliveries/{id}`（spec 记载的人工用途）；`/api/control/mode`、`/api/settings/safety`、`PUT /api/skills`、跳过/转人工接口（界面那一轮处理）。

**`apps/admin-web`**（只删与上面接口相关、或无人引用的）
- `api/client.ts`：删除 `getSandboxPolicy`、`getRuns`、`getRun`、`getRegistry`、`testTool`、`discoverModels`、调用已删接口的其他方法及其映射辅助函数。
- 删除 `pages/OverviewPage.vue`、`components/MetricCard.vue`、`components/ModelCredentialPanel.vue`、`navigation.ts`、`pages/SkillsPage.vue` 及其 spec。
- `preview-api.ts` 只做让构建通过的最小修改（界面那一轮会重写）。

**Skills**：删除 `skills/core-casework/content.md`、`skills/core-casework/manifest.json`、`skills/app-run-investigation/content.md`、`skills/app-run-investigation/manifest.json`（没有代码读取，`SKILL.md` 也没有链接它们）。

**`deploy/`**
- 删除 `migrate_legacy_model_config.py` 及 `deploy-production.sh` 中调用它的那一步。
- 删除 `switch-admin-production.sh`（一次性 Nginx 切换，无引用）。
- 删除 `release.py`、`release.manifest.example.yaml` 及 pyright include 中的对应项。
- 第 5.9 节的旧队列兼容。
- 不改：生产目录名与 Compose 项目名中的 `greenfield`（改名牵涉线上路径，与本次无关）。

**其他**：删除根目录 `scan_leaks.py`、`apps/pi-agent/scripts/smoke-ticket.mjs`（无任何引用；询问后负责人没有表示仍在使用，按建议删除）。

**测试**：删除只覆盖上述代码的测试：`tests/contract/test_contracts.py`、`test_runtime_bootstrap.py`、`test_telemetry.py`、`tests/unit/persistence/test_run_telemetry_repository.py`、`tests/unit/admin/test_run_telemetry_reads.py`、`tests/unit/deploy/test_release.py`、`test_production_config.py` 中 `migrate_legacy_model_config` 的用例、`tests/integration/persistence/` 中 outbox 与 claim/finish 部分、`test_dependency_boundaries.py::test_greenfield_does_not_import_legacy_agent`。

## 8. 留给实现者的

1. **核实一个疑点**：模型单回合超时（`ModelTurnWatchdog`）发生在首次 `session.prompt` 期间时，`agent.ts` 约 926 行可能把它转换成 `AbortError`，导致 Worker 走"中止"分支（记为中断、建后续任务），而不是 spec 写明的"第 1 次超时释放租约立即重试"。先写测试复现；确认属实就修正为走超时分支，与 spec 一致，并在交付时说明。不属实则不改。
2. 文件名、`deps` 的具体形状、判定函数的类型写法、测试的组织方式。
3. 原因代码对照表的完整清单与中英文措辞（白话，和现有后台语气一致）。
4. 提交的切分。要求：先做一个"只改结构、行为不变"的提交（迁移后的测试全部通过），再按第 5 节逐项提交，每项连同它的测试单独一个提交，便于单独回退。

## 9. 验证

- 每个提交都要通过：`pnpm --filter pi-agent test`、`pnpm --filter pi-agent build`、`pnpm --dir apps/admin-web test`、`pnpm --dir apps/admin-web build`、`uv run pytest -q`（不需要数据库的部分）、`uv run ruff check .`、`uv run pyright`。
- 需要 PostgreSQL 的测试（pi-agent 中读 `TEST_DATABASE_URL` 的 `job-queue`、`worker-steer`、`worker-public-delivery`、`endpoint-cooldown`、`queue-alerts`，以及 Python 的 Testcontainers 集成测试）需要 Docker。按负责人的规则：启动 Docker 前先说明要验证什么、启动哪些服务，等负责人确认；获准后使用独立项目名与临时数据卷，结束后清理本次创建的容器、网络、数据卷和镜像，禁止全局 prune。
- 第 5.3、5.4 节涉及工单锁与并发，必须有基于真实 PostgreSQL 的测试覆盖（现有 `job-queue.test.ts` 的风格）。
- 不写数据库迁移；部署流程只少了第 5.9、5.10 节列出的步骤。新代码写入的数据，上一个版本能正常读取（第 5.4 节已说明投递状态；运行记录多出的行和原因代码对旧版本无影响）。
- 不做生产部署；合并与部署时机由负责人决定。

## 10. 文档同步

- `docs/spec.md`：Job processing（监控频率、停机中断、重新排队、最终复核以返回值交付）、Delivery（单次许可）、Outcome（所有终态都写记录、原因代码）、Persistence（第 5.11 节的停用表与字段）、Deployment（回滚范围、部署步骤）、Admin console（删掉的接口）。
- `README.md`：Worker 必填环境变量、本地直接运行 Worker 的说明；删除对已删脚本的提及。

## 11. 审阅后补充的决定

文档写完后由一位实现者视角的审阅者通读并对照了代码。下面是由此补充的决定。前三条是我（Claude）的决定，负责人可以在读文档时推翻。

1. **后续任务在结束任务之前建**（第 4.4、5.3 节）。现状是先结束、后建且忽略错误。合并后的函数要校验租约，任务结束后租约已不在，所以必须先建；这样建失败也能让任务如实记为 `failed`。效果与现状相同：结束后有后续任务。
2. **SQL 直接结束的任务也写运行记录**（第 5.6 节）。负责人确认的原则是"任务真正结束就写记录"，`claimNextJob` 和 `endpoint-cooldown.ts` 里直接结束的任务也属于此类，所以一并补上，不新增告警。
3. **outbox 后备只删编造的数字**（第 5.10 节）。旧运行的回复正文只存在 `outbox_messages` 里，删掉后备会让后台看不到这些历史回复；编造的 `420` 毫秒删掉。
4. **复核通过后、发送之前被叫停的处理**：审阅者发现的现有行为与新流程的差异，交负责人决定。负责人 2026-12-08 选择按停止原因处理，见第 5.12 节。

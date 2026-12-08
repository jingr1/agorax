# Hermes Native Bridge（双桥合同 · Chat turn 同源）

> 状态：Phase 1 已接线（Hermes 1:1 Engine + commandPort，2026-10）；Chat turn Phase A–D ✅  
> 实现起步：[`src/server/agent-runtime/hermes-native-bridge.ts`](../src/server/agent-runtime/hermes-native-bridge.ts)  
> Engine 宿主：[`src/screens/chat/lib/hermes-agent-engine.ts`](../src/screens/chat/lib/hermes-agent-engine.ts) · runtime [`src/stores/hermes-chat-runtime.ts`](../src/stores/hermes-chat-runtime.ts)  
> Turn identity / adapter：[`src/lib/chat-turn-identity.ts`](../src/lib/chat-turn-identity.ts)、[`src/lib/hermes-activity-adapter.ts`](../src/lib/hermes-activity-adapter.ts)、`packages/agent-activity-core`  
> 映射表：`collab.db` `agorax_run_mapping`（[`src/server/agorax-run-mapping.ts`](../src/server/agorax-run-mapping.ts)）  
> 对照：[`docs/managed-agent-daemon-mapping.md`](./managed-agent-daemon-mapping.md)

## 1. Dual-bridge 模型

Agorax 对前端暴露同一套 `AgentActivityAdapter` / `AgentSessionEngine` 合同，背后有两条互不替代的桥：

| Bridge | 执行面 | Canonical 真相源 | 产品入口 |
| --- | --- | --- | --- |
| **Managed** | `agorax-agentd`（CLI providers） | daemon SQLite Session/Turn/Interaction | 1:1 managed chat、群聊 managed 成员 |
| **Native (Hermes)** | Hermes Gateway +（Swarm）tmux | **Agorax 发起的 1:1 展示消息**：daemon `agent.db` `workspace_agent_messages`（与 Managed 同表，`provider=hermes`）；Gateway `state.db` 仅执行上下文 / compaction / CLI·Swarm。映射：`agorax_run_mapping` | 1:1 Hermes chat（`send-stream`）、群聊 Hermes、Swarm dispatch |

```text
AgentSessionEngine
  ├─ managed bridge ──► agorax-agentd REST/WS
  └─ native bridge  ──► Hermes Gateway / send-stream
                          └── Swarm/tmux 仅作投影（不伪装成 child Session）
```

`HermesAdapterStub`（probe-only）与 tmux / swarm-dispatch **继续有效**；native bridge 是并行增长路径，不替换 Swarm 执行模型。

**运行时可以不一样；身份、事件、settle 合同必须同源。**

## 2. Chat turn 分层（运行时分叉 · 接口同源）

```text
┌──────────────────────────────────────────────┐
│ UI 投影（气泡 / Activity / Stop）              │  只认 Engine VM
├──────────────────────────────────────────────┤
│ AgentSessionEngine（权威消息桶 + reconcile）   │  统一接口
├──────────────────────────────────────────────┤
│ Turn / Message 合同                            │  messageId · delta · settle
├──────────────────────────────────────────────┤
│ Runtime Adapter                                │
│   managed  → daemon activity WS                │
│   Hermes   → hermes-activity-adapter ← SSE     │  厂商协议止步于此
└──────────────────────────────────────────────┘
```

| 层 | 统一 | 可不统一 |
| --- | --- | --- |
| 合同 | `messageId` 生命周期、`message_delta` vs settle、禁止换皮 | — |
| 事件 | `@agorax/agent-activity-core` 的 Activity 形态 | 厂商原始 SSE / CLI JSON |
| 接口 | Engine apply / reconcile / 读消息 | — |
| 运行时 | — | Gateway、Claude CLI、Codex… |

### 2.1 Message Identity

| 角色 | id |
| --- | --- |
| User（乐观 + 权威） | **Hermes** `user:<clientSubmitId>`（gateway `platform_message_id`）；**Managed** `client-submit:user:<id>`（Host/daemon）。乐观只进 overlay，权威 reconcile 驱逐；两侧各自与权威存储同前缀，不靠正文去重 |
| Assistant 正文 | `assistant:<runId>`（首条 durable 行由 daemon/SSE 写出；发送时不种本地 pending assistant） |
| Reasoning | `assistant:<runId>:thinking` |
| Tool | `toolcall:<toolCallId>` |

首包分配，流式 / 落库 / 历史同一行。禁止结束后换 ID 换皮。

**展示 SoT（硬合同，禁止半成品双源）：**

| 状态 | 谁写列表 | 禁止 |
| --- | --- | --- |
| 开 turn / busy / settling | Gateway SSE → adapter → Engine overlay；thinking/tool **必须在 busy 期写入 live host**（Activity 不得等 settle 才首秀） | `mergeHermesHistoryWhileBusy` / RQ history 并入桶（曾导致跨 turn length-win）；用 Workspace Stop UUID 当 `assistant:<uuid>` host |
| Idle（已 settled） | Tutti `session/reconcile`：`authoritativeMessages` + `requiredHistoryRevision` fence → `historyAuthoritativeSnapshotReceived` | 用过期 RQ cache 在 `turnBusy=false` 时整页灌桶；history↔live length-win；gateway `msg-*` 当 Agorax 展示 |
| Settle | SSE `done.message` 即终稿并关流；**daemon persist 在 done 之后旁路**（不阻塞 EOF/busy）；若 done 带 `historyRevision` 才权威 reconcile fence；无 revision 不 authoritative-replace | settle 后再拉 `/api/history` 补洞 stamp；无 fence 的 RQ replace；把 persist 放回 done 关键路径 |

**Run id 合同：** `send-stream` 的 Workspace UUID 仅绑定 Stop/Abort；SSE `started` **不**把它当作 `runId`。Durable host 只在 gateway `run_*`（`isHermesDurableRunId`）出现后分配；此前 thinking/text 在 adapter 内缓冲，拿到 `run_*` 后一次性 flush 到 `assistant:<runId>` / `:thinking`，busy 期即可画 Activity。

`send-stream` 经 daemon `POST …/hermes-bridge/sessions/:id/activity` 把强 id 写入 `workspace_agent_messages`（需 `AGORAX_MANAGED_AGENT_URL`）。**核心边界：Gateway + `state.db` = 执行面；daemon `agent.db` = 展示归档面（不充当 Hermes live turn 状态机权威）**：

- **单次终态旁路归档（零 live 槽位毒化）**：`send-stream` 取消开 turn 时的 `phase='running'` 异步写入，改为在所有终态出口（`run.completed` / `error` / 超时 / 异常 / disconnect）**先发 SSE 终态帧并关流，再单次幂等旁路归档**（`settled: true`）。Go daemon `hermes_bridge.go` 对该路由只落 `TurnPhaseSettled`，并在写入前自动收敛同 session 下遗留的 stale non-settled turn，杜绝 `already has live turn` 400 与刷新后僵尸 `activeTurn`。
- **高性能 Backfill（Watermark Fast Path + 1-Shot Batch Import）**：`agorax_run_mapping` 持久化 `profile_name`（`O(1)` 直达 `hermes:<profile>`，旧行命中后自愈回写）。打开映射会话时先做轻量 SQLite 水位查询（`COUNT / userCount / MAX(id)`，不读正文/工具大字段）；命中内存 LRU 水位缓存则零正文读、零正则 strip、零 HTTP POST 直接返回；确有缺口时，通过 `batchImport: true` **单次 HTTP POST** 批量写入全部缺失 turn + 消息，消除 `O(N turns)` 串行往返。
- **前端单路 Engine Reconcile + SSE 终态即收口**：
  - `parseSseStream` 收到 `event: done` 或 `event: error` 后立即 `reader.cancel()` 退出循环并结算 `turnBusy=false`，不再死等 HTTP/TCP EOF（防止服务端 `finally` 或长连接代理锁死前端）。
  - Hermes 1:1 前端关闭非 Portable 的 React Query `/api/history` 双拉与 20s/60s 轮询，也关闭 `waitingForResponse` 锁、5s/10s failsafe 及 2.5s/5s 周期 `active-run` 轮询；历史统一走 `/api/hermes/engine/session/:id/{detail,messages}`（默认页大小 `500`）。
  - 无 mapping 的纯 CLI / Swarm 外部 `state.db` 会话由 Engine `detail`/`messages` 端点直接投影为只读 `AgentActivityDurableMessage[]`（标 `external: true`），不再 404 回退第二条读路径。
- `collab.db` `hermes_canonical_*` 仅为迁移期只读回退，不再写入。Gateway compaction 只影响执行上下文。

### 2.2 Adapter 职责

- **Managed**：daemon 已发 Activity；`event-bridge` 只转发。
- **Hermes**：`hermesSseToActivityEvents` 把 `started|chunk|thinking|tool|done` 译成同一套 `message_delta` / `turn_update`。
- UI **不**直接吃 Hermes SSE 业务语义；Hermes 1:1 列表与 busy 只订 Engine（`selectHermesChatState`）。`chat-store` write-through 仅作 SSE 侧信道 / portable 遗留，**不是**列表真相源；`streamingText` / `streamingThinking` / `activeToolCalls` 等 list sidecar **仅 portable** 传入，Hermes 1:1 不喂。
- **列表投影同源：** `projectActivityMessagesToChat` + `selectAssistantStreamingMessageId`（`activity-list-projection.ts`）同时服务 `selectHermesChatState` 与 `selectManagedAgentChatState`。禁止一边 fold、一边 1:1 map。
- **send 种壳同源（Tutti overlay 合同）：** `ingestEngineUserPromptMessage`（Hermes / managed 共用）在 submit 前只把乐观 user 写入 **coordinator overlay**（`seedOptimisticMessage`），**不**进 Engine durable 桶。Hermes 种 `user:<clientSubmitId>`；Managed 种 `client-submit:user:<id>`（与 Host 落库一致）。权威到达后 `reconcileAuthoritativeHistory` 按 submit/turn 驱逐 overlay。开回合 UI 用 transcript `processing:<clientSubmitId>` 脉冲。首条 assistant 等 daemon/SSE durable id；`applyOpenAssistantStreamingChrome` + `foldOpenTurnIntoLiveHost` 只折那条真实 host。

### 2.3 Settle（Tutti 对齐：`running → settling → settled`）

- 成功 `done` → `turn_update` `phase=settling`（`activeTurnId` 保持；composer busy / fold 仍开）
- commandPort 在 settling 内：用 SSE `done.message` 作为终稿；**禁止**再拉 `/api/history` 做 length-win stamp（见 `shouldFetchHistoryForSettle` ≡ false）
- daemon `hermes-bridge` **不得**阻塞 `done`/关流：persist 在宣告完成之后 fire-and-forget。`done.historyRevision` 仅在仍随 done 下发时用于权威 reconcile fence；无 revision 时靠 `done.message` stamp + 懒 backfill，不因 bridge 慢/挂/400 卡住 Engine `turnBusy`
- `error` / failed / interrupted `done` → 直接 `phase=settled`
- Composer busy 跟 `phase !== settled`（见 `selectHermesChatState`）
- **禁止**在成功 `done` 瞬间开输入框（须等 settled）
- **开 turn / settling 期间**：`foldOpenTurnIntoLiveHost` 把 last-user 之后的工具/中间正文并进唯一 host；有线程内 host 时底部 Thinking pill 必须关（禁止 `liveToolActivity` 单独点亮）

### 2.4 Managed composer 与能力状态

- 运行中 follow-up 使用 Engine prompt queue；排队项不提前写入消息列表，清空队列不留下乐观用户消息。等待审批等非 `active_turn` 阻塞仍禁止提交。
- Steer 只在 canonical `activeTurnGuidance=true` 时开放，`guidance` 与精确 `targetTurnId` 通过 Workspace input API、daemon HTTP 转交既有 Host；不得降为普通新 turn。部署此功能须同时更新 daemon 二进制。
- 中断后发送只在 `interrupt=true` 时开放；先请求 Stop，再排队新消息，权威 turn settled 前不发送。不可用的 busy mode 回退到排队。
- 图片与会话模型切换由 canonical capability 控制；`null` 表示未知，不假定支持。文本附件保持可用；Hermes 未传 managed capability 时沿用原有控件行为。Plan/Compact 的能力声明不等于已提供对应命令入口。
- managed 会话请求失败保留已有列表并显示错误；重试清除错误，删除成功后才退出当前会话。提交失败保留 composer 草稿。
- MCP 平台绑定返回 `assigned` 或 `disabled`；只有真实 `connected/ok` 状态显示 Connected，缺少连接证据显示 unknown，禁止以 enabled 或绑定数量推断连接成功。
- managed slash 菜单使用 `GET /api/agents/:id/commands?sessionId=...` 的会话/provider composer-options；daemon 返回实际 `SessionCommandSnapshot`，不再共用 Claude Code 的固定目录。可选命令需同时满足 provider 目录与 canonical capability；`/help` 展示当前目录，异步命令失败保留草稿。

### 2.5 Chat turn 分阶段（A–D）

| Phase | 内容 | 状态 |
| --- | --- | --- |
| A | Identity + Hermes write-through（不换皮） | ✅ |
| B | Hermes SSE → Activity 纯 adapter | ✅ `hermes-activity-adapter.ts` |
| C | Native bridge 真接线：send-stream → adapter → Engine | ✅ `createHermesAgentEngine` + commandPort（`/api/send-stream` / `/api/runs/.../stop` 仅 port 内）；`agorax_run_mapping` 落 collab.db；SSE→adapter→`coordinator.ingestEvent` |
| D | Hermes 1:1 UI 只订 Engine（与 managed 同 hook 投影） | ✅ 列表 ← Engine；busy 时 RQ history **no-op**；settle 后 Tutti `session/reconcile` authoritative fence；Activity 桶内 reasoning/tool/text 可分行存储，**投影** `projectActivityMessagesToChat`（Hermes + managed 同源）折回唯一 host。禁止 chat-store→RQ history 双写。send → `ingestHermesUserPromptMessage`；adapter 首包 `set` 锚点 |

## 3. 所有权

- **Canonical Session / Turn / Interaction** 是终态权威。UI、群聊卡片、mission 列表只投影。
- **观察量（非权威）**：`runtime.json`、tmux 存活、LangGraph checkpoint、gateway WS 连通性。
- **禁止**：把 Swarm worker assignment / Human Gate / mission gate 伪装成 managed child Session 或 provider Interaction。

## 4. Identity 映射（`agorax_run_mapping`）

Workspace 侧（或 collab.db）维护稳定映射，避免把 gateway id 直接当 `agentSessionId` 泄漏到 engine：

| 字段 | 含义 |
| --- | --- |
| `agentSessionId` | Agorax / engine 侧会话 id（UUID） |
| `turnId` | Agorax / engine 侧回合 id |
| `gatewaySessionId` | Hermes gateway session key（可空直至 Create） |
| `assignmentId` | Swarm assignment id（仅 Phase 3+；可空） |
| `hermesRunId` | gateway / send-stream run id（可空） |
| `profileName` | 所属 Hermes profile 名（`O(1)` 定位 `hermes:<profile>`，旧行命中后自愈回写） |
| `bridgeKind` | 恒为 `hermes-native` |
| `updatedAtUnixMs` | 映射行更新时间 |

映射规则：

1. CreateSession → 打开 gateway session；**durable `agentSessionId` = `gatewaySessionId`**（避免 Engine UUID 与 gateway 分叉导致刷新后 mapped 空页）。若 Host 曾预分配 UUID，仍写一条 UUID→gateway 映射供过渡查找。
2. SendInput → 新 `turnId`，调用 gateway send-stream，绑定 `hermesRunId`；hermes-bridge persist 写入 daemon `hermes:<profile>` 下的 gateway session id。
3. CancelTurn → 走 gateway abort API；**禁止**对 tmux TUI 发送 C-c 杀进程。Turn cancel = 停止等待 + canonical settle（`outcome=canceled`）。
4. Reconcile / `/api/history` → `resolveHermesDaemonSessionLookup`（gateway 优先）；mapped 时先按需 `state.db`→daemon 懒 import，再读 daemon。daemon 404 不是 confirmed empty，可回退 gateway/profile（仅无 mapping / 未确认空页）；mapped 且 daemon 确认 0 行（import 后仍空）才返回空页。History 的 `profile` 必须与 persist 的 workspace profile 一致。

## 5. Cancel 规则

| 场景 | 行为 |
| --- | --- |
| Managed | Host `CancelTurn` → provider abort |
| Native 1:1 | Gateway abort / stop waiting；settle Turn |
| Native Swarm / tmux | **禁止 C-c 杀 TUI**；cancel = 停止编排等待 + 标记 Turn/assignment 结算 |
| 未知 / 无映射 | fail closed，不报告假成功 |

### 群聊 Pause / Resume

- Pause 先持久化 `paused`、递增 epoch 并持有所有成员，再等待实际运行时取消。Hermes 只调用该成员 profile 下精确 run 的 `/v1/runs/:id/stop`；run ID 尚未到达时保留取消意图，收到 started 后再停止，不使用 profile 级停止。
- managed 按 display run 的 binding 解析 canonical Session/Turn，interrupt 后仍等待该精确 Turn settled；不能用旧轮次已结束或取消请求已接受代替完成。
- 取消登记跨 HMR 保留。等待有上限；失败/超时返回 409、房间保持 paused，可重复 Pause/Resume 重试。UI 显示等待状态和错误，不把失败当成功。
- 旧 epoch 的回复、失败和水位线更新全部丢弃。Resume 等待旧 turn 收尾后解除 holds，主动驱动保留的未读内容；继续使用成员的同一会话，但不复活已取消的 run。超时后仍在后台运行的 Hermes stream 也保留取消句柄。
- 完整进程重启或跨节点远程取消仍需要持久化的 run 控制映射；进程内取消登记不冒充跨节点权威。

## 6. Native bridge 分阶段

| Phase | 范围 | 本文件状态 |
| --- | --- | --- |
| **0** | 映射类型 + 包边界；不改执行路径 | ✅ skeleton |
| **1** | gateway 1:1：Create/Send/Cancel/stream → activity 事件 + Engine | ✅ `createHermesCommandPort`：activate→`/api/sessions`；sendInput→`/api/send-stream` SSE→`hermesSseToActivityEvents`→ingest；cancelTurn→`/api/runs/:id/stop` + `phase=settled` `canceled`；映射落库 |
| **2** | 群聊 Hermes 成员 Turn 投影 + 精确 cancel/resume | 精确 Pause/Resume 已接线并覆盖身份/竞态/恢复测试；完整群聊 Activity 投影仍待补齐 |
| **3** | Swarm assignment ↔ Turn；Human Gate 仍属 Hermes | 文档预留 |
| **4** | Interaction：gateway `approval.request` → Interaction 投影 + `AgentInteractionPanel` + `POST /v1/runs/{id}/approval` 回写 | ✅ 1:1 Hermes chat（见 `hermes-approval.ts` / send-stream / hermes-agent-engine） |
| **4+** | Goal/Fork 后置 | 文档预留 |

## 7. 与 Runtimes 页的关系

Hermes 在 Settings → Runtimes 的「就绪」= gateway probe（`probeHermesProfileGateway`），与 native bridge hydrate **解耦**：probe 失败不伪造 bridge Create 成功。1:1 UI Send/Stop 已经 Engine commandPort（内部仍调既有 `send-stream` / `runs/stop`）；Swarm/tmux 路径不变。portable / local-model 仍是 Workspace `send-stream` 传输分叉，经同一 port 发出，不必单独 Engine 化。

## 8. 非目标

- 把 Hermes tmux 长会话改成 managed `startRun` 进程模型
- 整包替换为外部 Agent GUI
- 在 native bridge 内重实现 Swarm 编排
- 在 UI 里维护两套 merge（Hermes history cache vs Engine overlay）作为列表终态 — Hermes 1:1 已切 Engine-primary
- 用正文 fingerprint 折叠「看起来像重复」的气泡 — 身份必须以 `messageId` / turn 对齐；正文折叠只是掩盖 gateway `msg-N` 与 live `assistant:<runId>` 分叉
- 把 Swarm tmux 伪装成 managed child Session
- 用正文 fingerprint 当 React key
- 用 Agorax SQLite **整体替代** gateway `state.db`（执行上下文、CLI、Swarm transcript 仍归 Gateway）
- 在 `collab.db` 再造第二套消息状态机作为展示真相源（展示权威必须是 daemon `agent.db`）

# 架构

Studio 是模块化单体：同一个 Fastify Backend 提供 REST、SSE、数据投影与生产环境静态页面。只有 Worker 生命周期独立到 TypeScript Supervisor 进程，采样交给小型 Python 进程；没有引入消息代理或额外数据库。

```mermaid
flowchart LR
  Web[React Dashboard] -->|REST and Last-Event-ID| API[Fastify API]
  API -->|SSE committed cursors| Web
  API -->|Typed Unix socket IPC| S[Supervisor]
  S -->|Device lease and setup| H[Detached worker host]
  H -->|Bubblewrap and readonly modules| W[Python Worker]
  W -->|Durable outbox and scoped token| API
  C[Independent hardware collector] -->|Durable outbox| API
  API -->|Journal and projections in one transaction| DB[(SQLite WAL)]
```

## 模块边界

- `apps/web`：React Router 页面、TanStack Query 与 SSE 恢复。shadcn/ui 源码组件模式（CVA、Tailwind、语义颜色）用于控制台布局；ECharts 按需加载、Monaco Worker 随站点分发。浏览器不持有 Telemetry 密钥，也没有本地进程操作入口。
- `apps/api`：Zod 校验 REST 和 IPC 请求；Ajv 校验协议。Repository 负责数据库与查询、领域层负责状态机和证据判定。API 可以记录一个待调度 Run 并发送 IPC，不能创建或杀死 Worker。
- `apps/supervisor`：Unix socket、运行约束和恢复；Detached host 拥有 bwrap、设备锁和进程终止。Python Worker、采集器分别通过 SDK 发遥测，不读写 Studio 数据库。
- `packages/contracts`：唯一的跨语言 JSON Schema；生成 TypeScript 联合类型，Python 在同一文件上校验。`packages/telemetry-ts` 和 `python/telemetry` 提供持久化、重试、事件 ID、上下文、心跳、指标及制品发布。

## 数据与证据

Run 持有不可变配置快照；Iteration 是一个编号的优化周期；Experiment 是其中的候选节点，一轮可有多个，并通过同一 Run 内的父版本引用构成谱系。事件日志、状态投影、Benchmark、Metric、Artifact 和版本历史使用外键、唯一约束和查询索引。启用 `foreign_keys` 和 WAL，迁移在事务中执行。所有事件和投影时间使用 UTC。

一次 Telemetry 接收在同一 SQLite 事务内检查事件 ID、写入全局 journal cursor、应用状态变更。相同 ID 和相同内容返回原 cursor；不同内容或非法迁移返回 409，小范围回滚不会留下部分证据。Producer `sequence` 只在自己的 spool 内有序；SSE `id` 是 journal cursor，首次发送检查点，续传从 `Last-Event-ID` 之后读取。客户端去重并合并数据刷新。SQL 查询不从文件路径读取制品；验证 SHA-256 和长度后按 ID 存储不可变内容。

Run 从 `QUEUED` 到 `RUNNING`，可在 `PAUSED` 间转换，终态只有 `COMPLETED`、`FAILED` 或 `STOPPED`。正常结束前必须完成所有活跃候选和轮次；失败和停止会关闭当前未决分支。Experiment 从源码、构建、正确性到 Benchmark 按证据推进；缺少源码、构建/正确性未通过、工作负载或 Ascend 设备型号/CANN 版本不匹配，都不能验收到可信结果。Benchmark 对比使用配置的 Shape、dtype、warmup/repeat 和各 workload 平均延时；基线延时由数据库计算，不能提交自定义 speedup。自动晋升还要求改善当前最佳（首次可设基线）；人工回滚只移动选中指针到已验收的祖先，保留所有可复现快照与审计轨迹。不部署代码到生产设备。

## 启动、掉线、恢复

`POST /runs` 先持久化 `QUEUED`，再发 `start`。Supervisor 按 Run ID 持久化租约、对同一请求幂等；API 会重新投递没有生产者事件确认的启动意图，拒绝明确冲突，但不会把连接丢失作为 Worker 失败。Backend 停止不影响 Supervisor、硬件锁或 Worker 运行。

Supervisor 文件用原子替换保存启动尝试和控制 revision。Worker 在检查点内把 Pause/Resume 排入同一个 outbox 再写确认，避免控制事件越过已排队的工作事件。进程内心跳单独写入本地文件，不依赖网络；Supervisor 用 boot ID/PID/start ticks 验证已有 host，恢复时不重跑仍存活的进程。异常退出或过期心跳最多重启两次，Worker 按稳定事件 ID 从 spool 接续；超时或 Stop 后先终止 Worker，再独立投递待发事件和终态。API 重启时浏览器只重连 SSE，不重建任务。日志按尝试、流大小轮转，SQLite 事件留作审计。

## 隔离与信任边界

默认服务仅监听 loopback，但本机 Operator API 同样需要令牌。Fake demo 在私有文件生成不同的 Operator 和 Telemetry 凭证；Worker 只得到派生的单 Run 凭证，不能修改 Studio 配置、控制其它 Run 或注册其它设备。Supervisor socket 仅服务账号可访问；IPC 只接受固定动作与配置。Bubblewrap 只读挂载解释器、Studio Python/协议和必要依赖，仅当前工作区及临时文件可写，不挂载其它工作区、配置、数据库、控制 socket。Device flock 是协作租约，并不是硬件或网络隔离；部署只运行可信 Agent 模块与依赖，并按需在系统边界限制网络及设备访问。

Fake NPU 和实测 Ascend 携带独立的 `source`。不可用数据用 `null` 加 `unavailable`/`unsupported` 表达。Host 实时采集与离线 msProf 报告不共享统计；实体 NPU 验证边界见 [Ascend 适配](ascend.md)。

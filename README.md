# Ascend Optimizer Studio

Autonomous Kernel Optimization Control Center。用于观察和管理 AI 算子优化 Worker：查看阶段、实验、正确性与 Benchmark 证据、版本演化、NPU 与主机指标，并通过独立 Supervisor 控制任务。

## 无 NPU 快速启动

在 Linux 上准备 **Node.js 22.13+、Corepack 或 pnpm 10、Python 3.10+、uv、Bubblewrap（支持非特权用户命名空间）和 util-linux 的 flock**。默认使用 Fake Agent，不需要 Torch、CANN 或 NPU。

```sh
corepack pnpm install --frozen-lockfile && uv sync --locked && corepack pnpm dev
```

有 pnpm 时可直接用 `pnpm` 替代 `corepack pnpm`。打开 <http://127.0.0.1:5173>，在登录页输入本地终端 `cat data/.operator-token` 读出的令牌。首次启动会自动创建一个模拟优化任务；可在 **Configuration** 启动新任务。数据留在 `data/`，重复启动不会清空历史。

## 平台功能

- **Overview / Agent Live**：优化目标、阶段、结构化假设和计划、工具调用、资源指标及实时事件。
- **Experiments / Performance / Evolution**：候选详情、本地 Monaco Diff、按 Shape/实验比较、性能图、版本血缘和已验证祖先回滚。
- **Devices / Logs & Artifacts / Configuration**：硬件监控、日志筛选、校验过的制品下载、参数持久化及 Start/Pause/Resume/Stop。
- **进程恢复**：Backend 和 Supervisor 独立，Worker 拥有持久化出站队列；浏览器通过 SSE 游标续传。

| 指南                                                          | 内容                                                 |
| ------------------------------------------------------------- | ---------------------------------------------------- |
| [架构](docs/architecture.md)                                  | 进程边界、持久化、状态机、恢复与隔离                 |
| [Telemetry 协议](docs/telemetry.md) / [HTTP API](docs/api.md) | JSON Schema、生产者、请求、分页与 SSE                |
| [本地开发](docs/development.md) / [Fake Agent](docs/demo.md)  | 运行、测试和模拟实验说明                             |
| [Linux 服务器部署](docs/deployment.md)                        | systemd、认证、TLS 反向代理和运维                    |
| [Ascend 环境适配](docs/ascend.md)                             | 设备探测、实测 Benchmark、msProf Parser、Worker 接入 |

**证据边界**：Fake Agent 的算子结果和 Fake NPU 采集均明确标为模拟。真实 Ascend 需要兼容的 CANN、驱动和 TorchNPU；当前交付环境没有这些组件，未在实体 NPU 上验证，也不宣称有硬件加速结果。

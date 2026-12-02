# Fake Agent 演示

按 [快速启动](../README.md#无-npu-快速启动) 运行。在空数据目录中自动创建一条 Fake Run；重复演示时打开 **Configuration**，保留 `fake-0` 或选择模拟设备，填入 **Max iterations**，然后点 **Start run**。Start 使用表单的当前值；只有 **Save defaults** 会改变未来任务的默认配置。

每轮经过结构化分析、假设、计划、源码快照、构建模拟、正确性、Benchmark、结果决策与谱系记录。第 1 轮有基线和四个分支：`unrolled`（改善）、`staged`（退化）、`invalid`（编译失败）、`inaccurate`（正确性失败）。每个成功测量的候选写入按 Shape/Dtype 的合成 Benchmark；符合条件的候选还有模拟 Profiling 制品。后续轮次复用或派生于上轮分支，让 **Evolution** 可以展示多层谱系。Fake Agent 的 CPU/CANN 算子行为是模拟；独立采集器的 `host.cpu` 和 `host.memory` 是真实 Linux 指标。

在 **Agent Live** 看阶段、工具与心跳；在 **Experiments** 对比父版本快照或另选候选，下载报告；在 **Evolution** 回滚当前最佳指针到已验收的祖先。回滚保留新旧源码、Benchmark 和审计事件，不会将任何代码自动发布到生产。

**Pause** 在下一个 Worker 检查点生效；**Resume** 从该位置继续；**Stop** 让 Supervisor 停止 Worker 并等待已入队事件投递。演示掉线时用开发者工具看 `/api/v1/stream`：恢复连接会发送 `Last-Event-ID`，不需重新开始实验。

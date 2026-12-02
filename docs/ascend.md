# Ascend 环境适配

当前工作环境无 `npu-smi`、`msprof`、可识别的 CANN Toolkit 或 `torch_npu`，没有可枚举设备。**真实采集、驱动访问与算子性能未在实体 NPU 验证**。测试覆盖公开文档输出的夹具、缺失依赖与运行失败路径、TCP 投递、Fake NPU 和真实 Linux 主机采样。

## 现场验证

用目标服务账号确认下列命令与设备权限，先检查现有安装，不把驱动版本当成 Toolkit 版本：

```sh
command -v npu-smi msprof
npu-smi info
npu-smi info -m
msprof --help
STUDIO_PYTHON=/path/to/ascend-venv/bin/python sh deploy/collector.sh --probe
```

探测 JSON 列出工具是否存在、Toolkit 版本与来源、TorchNPU 是否可发现，以及 `devices` 和发现状态。`torch_npu: true` 只说明包存在；还需验证能导入、初始化与实际执行：选用 Huawei 明示兼容的驱动/CANN/PyTorch/TorchNPU 组合，将版本所需的 `ASCEND_HOME_PATH`、`ASCEND_TOOLKIT_HOME`、`LD_LIBRARY_PATH`、`PATH` 等配置到服务环境。按已安装 Toolkit 的 `set_env.sh` 确认可用路径。仅在已对照安装文件记录了确切版本时才设置 `STUDIO_CANN_VERSION` 覆盖值；`--probe` 会如实标注其配置来源。

采集器使用 [Atlas A2 的 npu-smi 命令参考](https://www.hiascend.com/doc_center/source/zh/Atlas%20200I%20A2/24.1.RC3/re/npu/Atlas%20A2%20%E6%99%BA%E8%83%BD%E8%BE%B9%E7%BC%98%E7%A1%AC%E4%BB%B6%2024.1.RC3%20npu-smi%20%E5%91%BD%E4%BB%A4%E5%8F%82%E8%80%83%2001.pdf) 和 [Atlas 800I A2 示例](https://www.hiascend.com/developer/techArticles/20251212-1) 所示表格；普通 `info` 提供状态，`info -m` 提供物理 NPU、片内 Chip 和逻辑 ID 的关系。显示 `ascend-<logical index>`。不识别的表头或缺失映射不会被猜作有效数据。HBM 容量优先于普通内存字段；AI Core Busy 单列，不伪装成总 NPU 利用率。未提供的带宽为 `unsupported`；设备上线但读数缺失为 `unavailable`；曾发现的设备失联会记为离线。Host CPU 首个采样需要建立 tick 基线，第一条值可以为 null。

## 真实 Benchmark Worker

在服务环境设置 `STUDIO_MODE=ascend`、两种独立令牌及 `STUDIO_PYTHON`。在 **Configuration** 选择已在设备探测中确认的 `ascend-N`，Operator 设为 `vector-add`。内置 Worker 仅做一轮基线与预分配输出对照：固定种子输入，使用配置的数值容差，与 CPU 参考逐 Shape 验证；每个实际 NPU 提交后同步设备，再记录平均墙钟耗时（µs，**包含 dispatch 与同步，不等同于 msProf kernel 时间**）和元素吞吐量。测量使用同一 dtype、shape、warmup、repeat、设备型号及 CANN 版本，没有真实测量时不会生成有效性能证据。新变体必须通过正确性、完整 Benchmark 且至少改善 0.5% 才被内置 Worker 验收。版本推广仍由该 Run 的 `auto_promote` 决定。内置 Worker 不调用 LLM；模型配置供接入的优化 Agent 使用。

Worker 由 Bubblewrap 以只读 Python 源码和允许的依赖运行，工作目录 `STUDIO_WORK_DIR` 可写；TorchNPU 必须能读取允许的 CANN/解释器路径和 Ascend 设备节点。Studio 按主机 Chip Logic ID 分配锁和设备，不向 Worker 转发改变设备编号的环境变量；以真实探测结果选择编号，不用 `ascend-00` 等别名。隔离策略不会授予设备访问权限，需由部署方为运行账号配置驱动访问组。

将现有 Agent 接入时，在 Supervisor 服务中设置 `STUDIO_ASCEND_WORKER_MODULE` 为 Python 模块名，`STUDIO_ASCEND_WORKER_PATH` 为单独的只读模块目录。使用 `agent.worker.ManagedWorker.from_environment().run("ascend", optimize)` 接管检查点、心跳、持久化和结束边界；自定义 Worker 必须用 `checkpoint(False)` 响应暂停，在耗时任务间持久化进展，并根据配置限制执行。`worker.publisher` 仅发送 [Telemetry 事件](telemetry.md)。不要直接写 Studio 数据库，不要输出模型私有推理或令牌。默认最大发送单件 1 MiB，大型 profiler 导出保留在 Worker 工作区并发送精简摘要或分件。

## 解析 msProf 导出

在 Ascend 服务器上用 [MindStudio Profiler 指南](https://www.hiascend.com/document/detail/en/mindstudio/2600/TITools/msProf/docs/en/getting_started/quick_start.md) 对实际 workload 导出报告。解析可在没有 NPU 的机器运行：

```sh
PYTHONPATH=python uv run --locked python -m ascend_adapter.profiling /path/to/PROF_export
```

可传 `op_summary_*.csv`、`msprof_*.json`、导出目录或单个 `PROF_…`。解析目录时优先 CSV，同一捕获不与 trace 重复累计；目录有多个同类导出需显式选择文件。统计的总时长是任务时长之和，跨 Stream 可重叠，不是设备墙钟。Worker 可使用 `ascend_adapter.profiling.summarize` 得到 JSON，先通过 SDK 注册类型为 `profile` 的制品，再发 `profile.completed` 引用该制品 ID。采集器不调用 msProf，也不把该离线统计写入实时资源曲线。

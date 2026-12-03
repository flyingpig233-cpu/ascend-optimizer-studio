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

在服务环境设置 `STUDIO_MODE=ascend`、两种独立令牌及 `STUDIO_PYTHON`。在 **Configuration** 选择已探测到的 `ascend-N`，Operator 设为 `vector-add`。内置 Worker 先建立 eager TorchNPU 基线；选 OpenCode Go 时生成原生 AscendC 候选，非 Go 时保留预分配输出和显式 ATen 对照。每轮只验证一个候选，受 `max_iterations` 限制（设为 `1` 则只测基线），方向耗尽即结束。

进化流程参考 [AscendC-Kernel-Agent 的评分流水线](https://gitcode.com/qq_41667743/AscendC-Kernel-Agent/blob/a1a440560a32e12853c0e89dcd0dad7fb90d017e/scoring/score.sh)。Studio 会保存每轮的源码、构建、正确性、Benchmark 和决策证据；失败候选不替换已验证的最优版本。内置 Worker 从最小 Shape 开始，用两个固定种子的 CPU 参考逐 Shape 校验配置的 dtype 和数值容差。通过后才在同一设备和 CANN 版本上按配置的 warmup 和 repeat 计时。每次提交后同步设备，耗时为平均墙钟时间（µs，**包含 dispatch 与同步，不等同于 msProf kernel 时间**），吞吐量为元素/秒。

新候选的所有 Shape 都有可比较的测量，且平均耗时比当前已验证的最优版本至少低 0.5%，才会被接受；是否更新 Studio 的选中版本仍由 `auto_promote` 决定。恢复时复用已落入 outbox 的阶段结果，并继续沿原谱系搜索。升级前请结束旧版内置 Ascend Worker 的活动 Run；已完成 Run 的历史证据保留不变。

在 **Configuration → OpenCode Go** 验证订阅密钥，再选择 Go 模型。真实 Run 按其不可变的 `opencode-go/<model-id>` 快照推理：API 仅发送目标、基准配置、设备型号和已提交的实验结果，密钥不进入 Worker。模型生成公开假设和验证步骤，并从注册的分块大小与最大核数中选一组。Studio 将参数渲染成 `candidate.asc`，不执行任意模型文本。方案和源码分别可在 Agent Live 和实验制品中查看。Fake Run 不消耗 Go 额度。

原生生成要求 Atlas A2/A3（`dav-2201`，TorchNPU 报告 `Ascend910B*` 或 `Ascend910_93*`）、兼容的 TorchNPU、CANN 9.0+、`bisheng` 在 Worker PATH 上，dtype 选 `float16` 或 `float32`。参考 [官方 `.asc` 动态库直调样例](https://github.com/mirror-cann/asc-devkit/blob/master/examples/01_simd_cpp_api/02_features/04_compile/02_dynamic_library_compile/README_en.md)。Worker 在候选工作区编译并保存共享库及 `build.log`，在 TorchNPU 当前流提交内核，尾块使用 [DataCopyPad](https://www.hiascend.com/developer/techArticles/20250627-1) 只搬运有效元素；构建失败或逐 Shape 正确性失败的候选不做性能验收。不满足工具链条件时不会发送模型请求。

规划按 Run 和轮次保存结果，重试不会重复调用模型；若 API 在请求发出后、保存结果前退出，该轮会明确失败，不自动重发可能已计费的请求。`max_tokens` 从实际回报的用量扣减，发请求前预留输入预算并限制输出；预算不足时结束搜索。Go 鉴权失败或返回无效方案时记录失败原因，不回退成内置方案。

慢推理期间仍可暂停或恢复；已发出的请求继续等待，不因暂停而重发，方案与用量在恢复后才进入 Worker 流程。

Worker 由 Bubblewrap 以只读 Python 源码和允许的依赖运行，工作目录 `STUDIO_WORK_DIR` 可写；TorchNPU 必须能读取允许的 CANN/解释器路径和 Ascend 设备节点。Studio 按主机 Chip Logic ID 分配锁和设备，不向 Worker 转发改变设备编号的环境变量；以真实探测结果选择编号，不用 `ascend-00` 等别名。隔离策略不会授予设备访问权限，需由部署方为运行账号配置驱动访问组。

将现有 Agent 接入时，在 Supervisor 服务中设置 `STUDIO_ASCEND_WORKER_MODULE` 为 Python 模块名，`STUDIO_ASCEND_WORKER_PATH` 为单独的只读模块目录。使用 `agent.worker.ManagedWorker.from_environment().run("ascend", optimize)` 接管检查点、心跳、持久化和结束边界；自定义 Worker 必须用 `checkpoint(False)` 响应暂停，在耗时任务间持久化进展，并根据配置限制执行。`worker.publisher` 仅发送 [Telemetry 事件](telemetry.md)。不要直接写 Studio 数据库，不要输出模型私有推理或令牌。默认最大发送单件 1 MiB，大型 profiler 导出保留在 Worker 工作区并发送精简摘要或分件。

自定义 Worker 可在 `optimize(worker)` 中调用 `agent.evolution.evolve(worker, create_backend)`，复用门禁和续跑逻辑。`create_backend` 返回 `agent.evolution.Backend`：提供实际设备型号和 CANN 版本，由 `propose(incumbent, history)` 返回未试过的策略名或 `None`（已无方向），再用 `candidate(strategy)` 提供源码快照和构建、正确性、Benchmark 回调。规划和候选读取需可重放，回调收到各自的持久工作目录；构建输出需可在进程重启后使用。候选独有的运行失败抛出 `CandidateError`，设备或环境前置条件失败抛出 `WorkerError`。可选的 `Candidate.profile` 在候选通过性能门槛后返回其 msProf 导出路径，Studio 会登记实际解析出的 `profile.json`；采集失败会记录在事件里，不伪造 Profiling 数据。

## ICT CdistGrad

`integrations/ict` 可把 ICT 的 `p=2` FullM 内核直调题目接入 Studio。需要 Ascend 910B3、已加载的 CANN Toolkit/AscendC 编译工具链、CMake 和 C++17 编译器；CdistGrad 不依赖 TorchNPU。用含固定 ops-math 提交的 checkout 打包可信源码和 ICT 补丁，目标目录必须是新的独立目录：

```sh
python3 integrations/ict/package_cdistgrad.py ../ICT "$OPS_MATH_CHECKOUT" "$CDISTGRAD_INTEGRATION_DIR"
```

在 **Supervisor** 的服务环境中设置 `STUDIO_ASCEND_WORKER_MODULE=studio_ict_worker`、`STUDIO_ASCEND_WORKER_PATH=$CDISTGRAD_INTEGRATION_DIR`，排空活动 Run 后重启 Supervisor。其它 operator 仍走内置 Ascend Worker。创建 Run 时设 `operator: cdistgrad`、选可用的 `ascend-N`，shape 以 `[B,P,R,M]` 表示（例如 `[1,3,17,7]`）。支持 `float32` 和 `float16`；`M` 不超过 4096，`B*P*R*M` 不超过 4194304。

每轮独立编译一个固定提交的内核配方。FP32 可验证上游、合并 `x2` DMA、有界除法和单块 `x2` 复用；FP16 可对比有界除法基线与批量 DMA。每个 shape 先过两个固定种子的 FP64 对照，再用 ACL 流事件测量配置次数的单次平均耗时（吞吐量为输出元素/秒）。正确性未过则不计时。选择 **OpenCode Go** 时，API 在基线通过后让模型从当前 dtype 未测试的配方中选一个，不执行模型输出的代码；使用本地规划时则按注册顺序搜索。两种规划都继承 Studio 的预算、证据和选优规则，不代表 ACLNN 或赛方验收。

### 全自动优化：生成、真机验证和选优

给 Studio 独占分配一张 Ascend 910B3；先用 `npu-smi info -m` 确认物理设备号、Chip Logic ID 与 `/dev/davinciN` 一致。使用新版本的 `package_cdistgrad.py` 重新打包上述 ICT 集成，并更新 Supervisor 的 `STUDIO_ASCEND_WORKER_PATH`。给 **API 和 Supervisor** 同时设置 `STUDIO_CDISTGRAD_AUTO_DEVICES=ascend-N`（多个设备用逗号分隔），排空 Studio 的活动 Run 后重启服务。该设备清单默认为空。Studio 锁只协调 Studio 的 Run，不会排除外部训练或推理任务；不要填共享或正在运行其它任务的卡。

在 **Configuration → Optimize CdistGrad automatically** 选择已验证的 **OpenCode Go** 模型和预留设备，设置 `[B,P,R,M]` shapes，再点 **Start automatic optimization**。FP32 固定不变；`max_iterations` 含基线，设为 `1` 时不会调用模型。勾选 **Auto-promote accepted candidates** 才更新选中版本。

Studio 先建立真机基线，之后将已验证最优源代码的 `ComputeForJ` 函数体和已提交结果交给模型。模型生成新的 UB 向量计算语句，而不是选择配方；Studio 验证语句并重建 AscendC 源码，固定内存索引、操作长度和零距离分支。编译与真机评测各在独立的无网络沙箱中进行，不带 Run 凭据；评测只映射分配的加速卡及驱动所需节点，使用可信 harness 做 FP64 对照和 ACL 流事件计时。正确性未过不计时；未达到 0.5% 提升不替换已验证最优。源码、构建、正确性、性能和决策可在 **Experiments** 查看。此模式不执行任意模型 C++；完整函数体的自由生成仍使用仅编译入口。

### 生成候选，仅编译

在 **Configuration** 点 **Generate + compile CdistGrad**，选择 **OpenCode Go** 模型，然后点 **Generate and compile**。等价 API 配置为 `operator: cdistgrad-compile`、`device_id: compiler`、`float32`、`auto_promote: false`。`[B,P,R,M]` shape 和容差只供模型参考。`compiler` 是串行的 CPU 编译槽，不是 NPU。

模型为固定提交的 `ComputeForJ` 生成替换代码。可信 Worker 通过管道把候选交给 detached host，host 启动独立的无网络沙箱；编译器不接触 Run 工作区、令牌或 NPU 设备。只编译内核目标，不执行或保留生成的二进制。Experiments 和制品可查看源码、编译结果和诊断日志。`BUILT` 表示待审，不表示通过正确性、获得加速或可晋升。普通 `cdistgrad` 配方 Run 不受影响。

## 解析 msProf 导出

在 Ascend 服务器上用 [MindStudio Profiler 指南](https://www.hiascend.com/document/detail/en/mindstudio/2600/TITools/msProf/docs/en/getting_started/quick_start.md) 对实际 workload 导出报告。解析可在没有 NPU 的机器运行：

```sh
PYTHONPATH=python uv run --locked python -m ascend_adapter.profiling /path/to/PROF_export
```

可传 `op_summary_*.csv`、`msprof_*.json`、导出目录或单个 `PROF_…`。解析目录时优先 CSV，同一捕获不与 trace 重复累计；目录有多个同类导出需显式选择文件。统计的总时长是任务时长之和，跨 Stream 可重叠，不是设备墙钟。Worker 可使用 `ascend_adapter.profiling.summarize` 得到 JSON，先通过 SDK 注册类型为 `profile` 的制品，再发 `profile.completed` 引用该制品 ID。采集器不调用 msProf，也不把该离线统计写入实时资源曲线。

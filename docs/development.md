# 本地开发

使用 Linux、Node.js 22.13+、pnpm 10、Python 3.10+、uv，以及支持用户命名空间的 `bwrap` 和 util-linux 的 `flock`。Ubuntu 上的系统依赖通常由 `bubblewrap` 和 `util-linux` 提供。在启用了 AppArmor 或禁用非特权用户命名空间的环境，按发行版方式允许 Bubblewrap，或在支持用户命名空间的 Linux VM 中运行；Supervisor 不会跳过隔离启动。

```sh
corepack pnpm install --frozen-lockfile
uv sync --locked --extra test
corepack pnpm dev
```

Vite 默认监听 `127.0.0.1:5173`，代理 `/api` 到 `127.0.0.1:4317`。Backend、Supervisor 和采集器进程由启动脚本分别拉起。首个 Fake Run 在空数据目录自动启动；登录令牌见 `data/.operator-token`。可用 `STUDIO_AUTODEMO=0` 禁止自动启动。

| 环境变量                   | 默认及用途                                                              |
| -------------------------- | ----------------------------------------------------------------------- |
| `STUDIO_DATA`              | `./data`，SQLite、制品工作区、凭证、Supervisor 状态和采集器 spool       |
| `STUDIO_PORT`              | `4317`，Backend 与 Vite 的 API 代理目标                                 |
| `STUDIO_MODE`              | `fake`；`ascend` 需要现场安装和独立凭证                                 |
| `STUDIO_PYTHON`            | 优先使用项目的 `.venv/bin/python`，否则 `python3`；也可指定支持的解释器 |
| `STUDIO_TELEMETRY_URL`     | 默认 `http://127.0.0.1:$STUDIO_PORT`，Worker 与采集器的目标地址         |
| `STUDIO_COLLECT_INTERVAL`  | 独立硬件采集周期，默认 5 秒                                             |
| `STUDIO_FAKE_STEP_SECONDS` | Fake Worker 演示节奏，默认 0.3 秒/阶段                                  |
| `STUDIO_AUTODEMO`          | 设为 `0` 禁止在空数据目录自动创建 Run                                   |
| `STUDIO_COLLECTOR`         | 设为 `0` 只停止开发脚本中的独立采集器启动                               |
| `STUDIO_DEVICE_LOCK_DIR`   | Supervisor 设备锁目录；多个实例共享同一设备时应配置同一目录             |

停止 `pnpm dev` 会停止 Vite、API、采集器和 Supervisor，故意保留活动 Worker 以便下一次恢复。要结束任务，请先点 **Stop** 并等待终态；不要在仍有 Worker 或待投递事件时删除数据目录。

## 验证命令

```sh
corepack pnpm check
corepack pnpm lint
corepack pnpm format:check
corepack pnpm test:protocol
corepack pnpm test
corepack pnpm test:python
corepack pnpm build
corepack pnpm exec playwright install chromium
corepack pnpm test:e2e
corepack pnpm probe:ascend
```

Vitest 测试包含实际 Node Supervisor、Unix socket、Bubblewrap 和 Python 子进程。Playwright 使用构建后的本地前端和临时数据库，覆盖鉴权、八个页面、实时更新、Monaco Diff、下载、回滚、任务控制与 Backend 重启。Playwright 1.56 在本次使用的 Ubuntu 26.04 上需在安装和运行命令前加 `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64` 以选择已验证的 Chromium 发行包；优先使用 Playwright 支持的系统。

修改协议时更新 [JSON Schema](../packages/contracts/telemetry-v1.schema.json)，再执行 `corepack pnpm exec tsx scripts/generate-contracts.ts`。事件、状态机和投影应与消费者一起修改。`corepack pnpm format` 用于 TypeScript、JSON、CSS 和 Markdown 格式化。

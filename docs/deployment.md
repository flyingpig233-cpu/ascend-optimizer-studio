# Linux 服务器部署

推荐生产拓扑：客户端 → TLS 反向代理 → loopback Fastify；Supervisor 和采集器独立由 systemd 管理。Vite 只用于开发。需要 Node.js 22.13+、pnpm 10 或 Corepack、Python 3.10+、uv、支持 `--disable-userns` 的 Bubblewrap、util-linux。选择没有其它服务凭证的专用账号和数据目录，数据文件保存在本地文件系统，不要放到 NFS 上。

## 构建与接入 systemd

1. 创建 `ascend-studio` 专用系统用户/组。将源代码放到 `/opt/ascend-optimizer-studio`，用构建用户执行 `bash deploy/setup.sh`；确保运行用户可读发布目录，发布目录不由 Agent 写入。若系统 Python 版本不合适，设置 `STUDIO_BOOTSTRAP_PYTHON` 为受支持的系统解释器。若 Bubblewrap 不在系统目录，在构建环境和 Supervisor 的 `studio.env` 中都将 `STUDIO_BWRAP` 设为受信任的 Bubblewrap 绝对路径。
2. 复制 [studio.env.example](../deploy/studio.env.example) 到 `/etc/ascend-studio/studio.env`，只允许 root 读取（`0600`）。分别使用 `openssl rand -hex 32` 生成两个不同随机值，设为 `STUDIO_OPERATOR_TOKEN` 和 `STUDIO_TELEMETRY_TOKEN`；不要把令牌放到 Git 或反向代理 URL。部署前按 [Ascend 环境](ascend.md) 验证设备并填写 CANN 路径，或保留 `STUDIO_MODE=fake`。
3. 在发布目录安装 units 并启动：

```sh
sudo install -m 0644 deploy/systemd/ascend-studio-* deploy/systemd/ascend-studio.target /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ascend-studio.target
sudo systemctl status ascend-studio.target ascend-studio-api.service ascend-studio-supervisor.service ascend-studio-collector.service
```

在主机执行 `curl -H "Authorization: Bearer $STUDIO_OPERATOR_TOKEN" http://127.0.0.1:4317/api/v1/system/health`。API 监听 loopback；应用页面与 API 同源。若只需临时访问，直接使用 SSH 转发：`ssh -L 4317:127.0.0.1:4317 studio-host`，浏览器访问 `http://127.0.0.1:4317` 并输入 operator token。

在 **Configuration → OpenCode Go** 输入订阅关联的 API key，验证通过后由 API 服务写入 `STUDIO_DATA/.opencode-go-token`（`0600`）。生产环境也可在 API 服务环境中设置 `STUDIO_OPENCODE_GO_API_KEY` 并重启 API；该值优先于本地文件，页面显示为只读。服务端需能访问 `https://opencode.ai`。额度检查和目录查询不调用推理。数据目录的完整备份应按包含凭据处理。

## 远程浏览器访问

配置 [Nginx TLS 模板](../deploy/nginx/studio.conf.example)，替换 DNS、证书和 Backend 端口，先运行 `nginx -t`。模板保留原始 Host，禁用 SSE 缓冲并拒绝外部 `/internal/`。只放行 HTTPS，保持 `STUDIO_HOST=127.0.0.1`；不用启动 Vite 或开放 Supervisor socket。API 的 operator token 仍然必需，即使已经过反向代理。对 Operator 访问仅使用可信设备上的页面；令牌保存在该标签页的 session storage，刷新保留，关闭标签页或清除令牌可退出。

## 重启、日志与备份

- `sudo systemctl restart ascend-studio-api.service` 不会停止 Worker。Supervisor 独立重启也会重新识别仍在运行的 detached host。Supervisor unit 刻意使用 `KillMode=process`，因此停止 target 等同于停止控制面，不等于终止任务；关机、撤销硬件权限或升级前先停止运行并等待终态。
- 使用 `journalctl -u ascend-studio-api -u ascend-studio-supervisor -u ascend-studio-collector` 查看服务日志。Worker 每次尝试的 `stdout.log` / `stderr.log` 在 `$STUDIO_DATA/supervisor/runs/<run>/worker/<attempt>/`，按大小轮转。事件日志和下载制品在 SQLite 持久化，日志文件轮转不会删除实验历史。
- 热备份应使用 SQLite 的备份 API（例如 `sqlite3 /var/lib/ascend-studio/studio.sqlite '.backup studio-backup.sqlite'`），不能只复制正在写入的数据库主文件。完整迁移先排空任务和 outbox、停止 target，再成套备份/恢复 `STUDIO_DATA`；恢复时确保属主、凭证和服务路径正确。不要独立清理锁文件或活动 outbox，避免失去恢复状态或绕开 OS 锁。
- 多套控制面共享同一设备时必须使用一致的设备身份和 `STUDIO_DEVICE_LOCK_DIR`，并保持 ASCII 标识中的逻辑设备编号唯一。不要用同一独立 SQLite 目录承载两个 API 写进程。

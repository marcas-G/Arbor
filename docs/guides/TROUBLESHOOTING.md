# Linux 常见环境问题排错指南

本指南汇总 Arbor 在 Linux 本机运行时的常见环境阻塞问题与排查步骤。排查前建议先运行统一诊断命令：

```bash
arbor doctor
arbor sandbox status
arbor sandbox check
```

---

## 1. Bubblewrap（`bwrap`）与 User Namespaces 问题

Arbor 在合格 Linux 环境下默认使用 `NativeOsSupportedOnly`（`bwrap` + seccomp）隔离执行命令；若沙箱检查失败，会安全停留在 `Disabled` 状态，不会回退为无隔离裸跑。

### 现象 A：`bwrap: command not found` 或沙箱检查提示缺少 `bwrap`

安装 Bubblewrap 后重新初始化沙箱环境：

```bash
# Ubuntu / Debian
sudo apt-get update && sudo apt-get install -y bubblewrap

# Fedora / RHEL
sudo dnf install -y bubblewrap

# Arch Linux
sudo pacman -S bubblewrap

# 验证并重新初始化
arbor sandbox check
arbor sandbox setup
```

### 现象 B：`bwrap: setting up uid map: Permission denied` / Ubuntu 24.04 AppArmor 限制

Ubuntu 23.10+ / 24.04 默认启用 `kernel.apparmor_restrict_unprivileged_userns=1`，会阻止非特权进程创建 User Namespace。

1. 检查内核参数：
   ```bash
   sysctl kernel.unprivileged_userns_clone kernel.apparmor_restrict_unprivileged_userns 2>/dev/null
   ```
2. 若 `kernel.unprivileged_userns_clone = 0`，需开启非特权用户命名空间（例如 `/etc/sysctl.d/99-arbor-userns.conf` 中设置 `kernel.unprivileged_userns_clone=1` 并执行 `sudo sysctl --system`）。
3. 若为 Ubuntu AppArmor 限制，请为 `/usr/bin/bwrap` 配置或启用系统自带的 AppArmor 放行 profile，然后重跑 `arbor sandbox check`。

### 现象 C：沙箱权威目录位于 `tmpfs` 或权限过宽

`arbor sandbox setup` 要求持久化数据与权威目录位于持久化文件系统（如 `ext4` / `xfs` / `btrfs`）且仅当前用户可读写（`0700`）。

- 避免将 `XDG_DATA_HOME` 或 `--data-dir` 指向 `/tmp` 等 `tmpfs` 目录。
- 若之前安装中断或更换了 `bwrap` 二进制路径，可执行强制重装：
  ```bash
  arbor sandbox setup --force
  ```

---

## 2. `seccomp` 过滤器或容器内嵌套运行问题

- 在 Docker / Podman 容器或受限 CI Runner 中运行时，默认容器 seccomp profile 或缺少 `CAP_SYS_ADMIN` 可能阻止嵌套 `bwrap` 与 seccomp 挂载。
- 在宿主机普通 Linux 桌面/工作站直接运行 Arbor 无需 root 权限；若必须在容器内运行，请确保容器允许嵌套 user namespace 与 `prctl(PR_SET_NO_NEW_PRIVS)` / `seccomp` 系统调用。

---

## 3. `systemd --user` 服务与后台进程问题

- 若通过 `systemd --user` 管理守护进程，请确认登录会话支持用户级 systemd 且环境变量完整：
  ```bash
  systemctl --user status
  loginctl enable-linger "$USER"   # 如需退出 SSH/桌面后保持后台服务存活
  ```
- **运行时上下文一致性**：数据库（`ARBOR_DB`）、数据目录（`ARBOR_DATA_DIR` / `XDG_DATA_HOME`）、项目根与模型配置是一个整体运行时上下文。**不要仅单独覆盖 `ARBOR_DB`**（若 `ARBOR_DATA_DIR` 与 `ARBOR_DB` 指向不一致，CLI 会以退出码 `5` fail-closed 拒绝启动）。
- 日常建议直接使用统一入口 `arbor start` / `arbor stop` / `arbor open`，并配合相同的 `--data-dir` 参数。

---

## 4. 网络代理、HTTPS 与公司网络环境

- Arbor 采用 **Linux Workspace Network V2** 模型：沙箱内命令无法直连宿主机或内网，公网 HTTPS / HTTP 流量经由受控宿主代理转发，并自动衔接宿主机上游代理（`HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`）。
- 若沙箱内 `npm install`、`pip`、`curl` 或 `git fetch` 报连接失败：
  1. 确认宿主机本身能访问目标公网地址；
  2. 检查宿主机代理变量是否指向仅监听 `127.0.0.1` 的本地代理，并核对 [`NETWORK_REQUIREMENTS.md`](NETWORK_REQUIREMENTS.md) 中的代理与端口要求；
  3. 确认未尝试访问被安全策略拦截的宿主机内网地址、回环地址或 `file://` 协议；
  4. 如需拉取私有 Git 仓库，请配置按项目的 HTTPS Git 凭据，不要依赖宿主机 `~/.ssh`（v1.0.0 默认不透传 SSH 密钥与 `:22` 端口）。

---

## 5. 端口冲突与绑定失败

- Arbor 本地工作台与 HTTP API 默认监听 `127.0.0.1` 本地端口。若启动时提示端口已被占用（`EADDRINUSE`）：
  ```bash
  # 查看占用端口的进程
  ss -tlnp | grep 8787
  # 指定其他本地端口启动
  ARBOR_HTTP_PORT=8899 arbor start
  ```
- 停止非默认端口上的实例时，请传入相同的端口环境变量或 `--data-dir`。

---

## 6. 数据库锁占用与崩溃恢复

- 若执行 `arbor backup create`、`arbor restore` 或重启时提示数据库写锁被占用：
  1. 先执行 `arbor stop`（携带与启动时一致的 `--data-dir`）；
  2. Arbor 的跨进程维护锁基于真实文件锁，不仅依赖 PID 文件；若确认旧进程已僵死，等待其退出或终止对应守护进程后再重试。
- 若守护进程异常崩溃后重启：
  - Arbor 会自动执行崩溃恢复并回收过期租约；
  - 若崩溃发生在 `shell` 等外部写操作中途，系统会将对应操作标记为 `OutcomeUnknown` 并挂起产生关注事项，不会静默重复执行，请在工作台核查实际外部状态后再决定继续或重试。
- 备份、校验与独立目录恢复步骤详见 [`BACKUP_RESTORE.md`](BACKUP_RESTORE.md)。

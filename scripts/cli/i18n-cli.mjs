export const CLI_MESSAGE_KEYS = [
  "cli.status.header",
  "cli.doctor.sandboxReady",
  "cli.doctor.sandboxBlocked",
  "cli.backup.created",
  "cli.upgrade.checking",
  "cli.upgrade.aborted",
  "cli.upgrade.completed",
];

const EXTRA_KEYS = {
  "zh-CN": {
    "cli.status.running": "Arbor 正在运行",
    "cli.status.stopped": "Arbor 当前未运行",
    "cli.doctor.buildReady": "应用文件已准备好",
    "cli.doctor.buildMissing": "应用文件尚未准备好",
    "cli.doctor.dataReady": "本地数据存储可用",
    "cli.doctor.dataBlocked": "本地数据存储不可写",
    "cli.doctor.serviceRunning": "Arbor 服务正在运行",
    "cli.doctor.serviceStopped": "Arbor 服务尚未运行（可以启动）",
    "cli.doctor.modelMissing": "尚未配置真实模型；配置完成后才能执行任务",
    "cli.doctor.modelConfigured": "已检测到模型配置和凭据；网络连接尚未验证",
    "cli.doctor.modelCredMissing": "模型配置存在，但凭据不可用",
    "cli.doctor.modelEnvConfigured":
      "已检测到环境中的模型配置；网络连接尚未验证",
    "cli.doctor.legacyDataHint":
      "检测到旧数据目录 {legacyDir}；当前已自动兼容读取，建议在停止服务后迁移至 {primaryDir}。",
    "cli.deprecation.hint": "提示：`{legacy}` 已弃用，请改用 `{replacement}`。",
    "cli.backup.linuxOnly": "用户数据备份恢复目前仅支持 Linux。",
    "cli.backup.missingArgs":
      "请明确指定备份目录；恢复还需要 --data-dir 指定一个尚不存在的新目录。运行 arbor backup --help 查看用法。",
    "cli.backup.buildNotReady": "应用文件尚未准备好，请检查安装或构建错误。",
    "cli.backup.verified":
      "备份校验通过：{count} 个文件及数据库内容引用均已核对。",
    "cli.backup.restored":
      "数据已恢复至 {target}；{leases} 条旧运行租约已失效。",
    "cli.backup.restoreNote":
      "项目源码、模型凭据和沙箱授权文件需要另外恢复。保持原实例停止，配置模型后使用此数据目录启动 Arbor；启动时会执行正常恢复检查。",
    "cli.backup.failed":
      "备份/恢复未完成（{code}）。请停止 Arbor，检查目录、文件完整性和权限；已有目标目录不会被覆盖。",
    "cli.backup.listEmpty": "受管备份目录中暂无历史快照（{dir}）。",
    "cli.upgrade.daemonRunning":
      "Arbor 正在运行，请先运行 arbor stop 停止服务后再执行升级（或传入 --stop）。",
    "cli.upgrade.checkFresh":
      "未检测到已有数据库；升级将在首次初始化时建立 v{targetVersion} 基线。",
    "cli.upgrade.checkAvailable":
      "检测到可升级的数据库（schema {fromSchema} -> {targetSchema}）。",
    "cli.upgrade.upToDate":
      "数据库已是最新版本（v{version}，schema {schema}）。",
    "cli.upgrade.unreleasedDev":
      "未公开发布的开发期数据库不支持自动升级至 v1.0.0；请导出所需文件后使用全新的 v1.0.0 数据目录。",
    "cli.upgrade.newerThanBinary":
      "当前数据库版本（schema {fromSchema}）高于程序支持版本（schema {targetSchema}）。",
    "cli.upgrade.buildFailed": "应用构建尚未就绪，无法执行升级。",
    "cli.logs.missing": "未找到守护进程日志文件（{logFile}）。",
    "cli.help.text": `Arbor — 长期运行项目工作区

用法：
  arbor [path] [options]
  arbor <command> [options]

核心服务：
  open [path]              启动 Arbor 并打开 Web 工作台（默认）
  start [path]             在后台启动守护进程
  stop                     优雅停止本地守护进程
  restart                  重启本地守护进程
  status                   显示服务状态、端口与数据上下文
  logs                     查看守护进程日志
  doctor                   全链路就绪诊断（产物、数据、沙箱、模型、服务）
  upgrade                  自动备份并升级本地 v1.0.0+ 用户数据库
  run <prompt>             向运行中的守护进程提交无头任务并流式等待结果
  tui                      进入交互式终端工作台（支持斜杠命令与流式输出）

管理命令组：
  sandbox <subcommand>     管理 Linux 沙箱环境（status | check | setup）
  backup <subcommand>      管理数据备份与恢复（create | verify | restore | list）
  config <subcommand>      查看与校验配置（path | show | validate）
  models <subcommand>      查看与测试模型部署（list | test）

全局选项：
  -C, --cd <path>          指定项目目录（等同于位置参数 [path]）
  -p, --port <port>        本地 HTTP 端口（默认：8787）
  -c, --config <path>      显式指定主配置文件路径
      --data-dir <path>    指定隔离数据目录（所有状态与配置收口于此）
      --lang <zh-CN|en>    输出语言（默认跟随 ARBOR_LANG / LANG）
      --json               以结构化 JSON 输出到 stdout
  -q, --quiet              静默模式，仅输出必要结果或错误
  -h, --help               显示帮助信息
  -v, --version            显示 Arbor 版本

运行 "arbor <command> --help" 查看子命令详情。
`,
  },
  en: {
    "cli.status.running": "Arbor is running",
    "cli.status.stopped": "Arbor is not running",
    "cli.doctor.buildReady": "Application artifacts are ready",
    "cli.doctor.buildMissing": "Application artifacts are not built",
    "cli.doctor.dataReady": "Local data directory is writable",
    "cli.doctor.dataBlocked": "Local data directory is not writable",
    "cli.doctor.serviceRunning": "Arbor service is running",
    "cli.doctor.serviceStopped":
      "Arbor service is not running (ready to start)",
    "cli.doctor.modelMissing":
      "No model provider configured yet; configure a provider before running work",
    "cli.doctor.modelConfigured":
      "Model configuration and credentials detected; network check not yet run",
    "cli.doctor.modelCredMissing":
      "Model configuration exists, but credentials are unavailable",
    "cli.doctor.modelEnvConfigured":
      "Environment model configuration detected; network check not yet run",
    "cli.doctor.legacyDataHint":
      "Legacy data directory detected at {legacyDir}; dual-read compatibility is active. Consider migrating to {primaryDir} after stopping Arbor.",
    "cli.deprecation.hint":
      "Deprecated: `{legacy}` is deprecated; use `{replacement}` instead.",
    "cli.backup.linuxOnly":
      "User data backup and restore currently support Linux only.",
    "cli.backup.missingArgs":
      "Specify backup directories explicitly; restore also requires --data-dir pointing to a non-existent directory. Run arbor backup --help for usage.",
    "cli.backup.buildNotReady":
      "Application artifacts are not ready; check installation or build errors.",
    "cli.backup.verified":
      "Backup verification passed: {count} files and database references verified.",
    "cli.backup.restored":
      "Data restored to {target}; {leases} stale execution lease(s) invalidated.",
    "cli.backup.restoreNote":
      "Project source files, model credentials, and sandbox authority files require separate backups. Keep the original instance stopped and start Arbor against this data directory.",
    "cli.backup.failed":
      "Backup/restore failed ({code}). Stop Arbor and verify directory paths, integrity, and permissions; existing targets are never overwritten.",
    "cli.backup.listEmpty": "No managed backup snapshots found in {dir}.",
    "cli.upgrade.daemonRunning":
      "Arbor is currently running. Run arbor stop before upgrading (or pass --stop).",
    "cli.upgrade.checkFresh":
      "No existing database found; upgrade will initialize a fresh v{targetVersion} baseline.",
    "cli.upgrade.checkAvailable":
      "Upgrade available for database (schema {fromSchema} -> {targetSchema}).",
    "cli.upgrade.upToDate":
      "Database is already up to date (v{version}, schema {schema}).",
    "cli.upgrade.unreleasedDev":
      "Unreleased development databases are unsupported for public v1.0.0 upgrades. Export needed files and initialize a fresh v1.0.0 data directory.",
    "cli.upgrade.newerThanBinary":
      "Database schema {fromSchema} is newer than this Arbor binary (schema {targetSchema}).",
    "cli.upgrade.buildFailed":
      "Application build is not ready; unable to perform upgrade.",
    "cli.logs.missing": "Daemon log file not found ({logFile}).",
    "cli.help.text": `Arbor — long-running project workspace

Usage:
  arbor [path] [options]
  arbor <command> [options]

Core Service:
  open [path]              Start Arbor and open the Web workbench (default)
  start [path]             Start Arbor daemon in the background
  stop                     Gracefully stop the local daemon
  restart                  Restart the local daemon
  status                   Show service status, port, and data context
  logs                     View daemon logs
  doctor                   Run full readiness diagnostics
  upgrade                  Auto-backup and upgrade local v1.0.0+ user database
  run <prompt>             Submit a headless task and stream results from the daemon
  tui                      Launch the interactive terminal workbench

Command Groups:
  sandbox <subcommand>     Manage Linux sandbox (status | check | setup)
  backup <subcommand>      Manage data backups (create | verify | restore | list)
  config <subcommand>      Inspect and validate config (path | show | validate)
  models <subcommand>      List and test model deployments (list | test)

Global Options:
  -C, --cd <path>          Project directory (equivalent to positional [path])
  -p, --port <port>        Local HTTP port (default: 8787)
  -c, --config <path>      Explicit primary config file path
      --data-dir <path>    Isolated data directory (contains all state & config)
      --lang <zh-CN|en>    Output language (defaults to ARBOR_LANG / LANG)
      --json               Output structured JSON to stdout
  -q, --quiet              Quiet mode; print only essential output or errors
  -h, --help               Show help for the current command
  -v, --version            Show Arbor version

Run "arbor <command> --help" for subcommand options.
`,
  },
};

const SUBCOMMAND_HELP = {
  "zh-CN": {
    open: `用法：arbor open [path] [options]\n\n启动 Arbor 服务并打开 Web 工作台。\n\n选项：\n      --no-browser         仅启动服务，不自动打开浏览器\n`,
    start: `用法：arbor start [path] [options]\n\n启动 Arbor 守护进程（默认后台运行）。\n\n选项：\n      --foreground         在前台运行（适配 systemd 等进程管理器）\n`,
    stop: `用法：arbor stop [options]\n\n向当前上下文管理的 Arbor 守护进程发送 SIGTERM 并等待退出。\n`,
    restart: `用法：arbor restart [options]\n\n优雅停止当前守护进程并重新在后台启动。\n`,
    status: `用法：arbor status [options]\n\n显示守护进程运行状态、端口、数据目录与状态目录。\n`,
    logs: `用法：arbor logs [options]\n\n查看守护进程日志。\n\n选项：\n  -f, --follow             持续跟踪新日志输出\n  -n, --lines <N>          显示的末尾行数（默认：50）\n`,
    doctor: `用法：arbor doctor [options]\n\n执行全链路就绪诊断（构建产物、数据目录、沙箱、模型与服务状态）。\n`,
    upgrade: `用法：arbor upgrade [options]\n\n自动备份并升级本地 v1.0.0+ 数据库。\n\n选项：\n      --check              仅检查升级状态，不写入修改\n      --stop               若服务正在运行，先停止后再升级\n`,
    run: `用法：arbor run [prompt...] [options]\n\n向运行中的 Arbor 守护进程提交无头任务，并实时流式接收回复与工具轨迹。\n\n选项：\n      --prompt <text>      任务提示词（也可通过位置参数或 stdin 传入）\n      --project <id|name>  指定目标项目（默认自动选择当前开放项目）\n      --workspace <id|name>指定目标工作区（默认根工作区）\n      --mode <plan|ask|bypass>  执行前切换工作区权限模式\n      --wait / --no-wait   是否等待任务完成（默认等待）\n      --timeout <seconds>  最大等待秒数（默认：300）\n      --url <http-url>     显式指定守护进程地址\n      --token <token>      显式指定访问令牌\n`,
    tui: `用法：arbor tui [options]\n\n连接运行中的 Arbor 守护进程，启动交互式终端工作台。\n内置斜杠命令：/mode /workspaces /switch /attention /approve /reject /checkpoints /rewind /git /diff /verify /stop /help /quit。\n\n选项：\n      --project <id|name>  指定初始项目\n      --workspace <id|name>指定初始工作区\n      --mode <plan|ask|bypass>  连接时切换权限模式\n      --url <http-url>     显式指定守护进程地址\n      --token <token>      显式指定访问令牌\n`,
    sandbox: `用法：arbor sandbox <subcommand> [options]\n\n管理本机 Linux 沙箱隔离环境。\n\n子命令：\n  status                   快速查看沙箱资格状态（秒级）\n  check                    运行真实 Linux 隔离检查（约 10–15 秒）\n  setup [--force]          初始化或强制重资格化沙箱权威\n`,
    backup: `用法：arbor backup <subcommand> [options]\n\n管理一致性用户数据备份与恢复。\n\n子命令：\n  create <dir>             创建 DB + Blobs 一致性快照与 SHA-256 清单\n  verify <dir>             离线校验备份完整性与哈希\n  restore <dir> --data-dir <new-dir>  恢复至全新空目录并失效旧租约\n  list                     列出受管备份目录中的历史快照\n`,
    config: `用法：arbor config <subcommand> [options]\n\n查看与校验生效的 Arbor 配置。\n\n子命令：\n  path                     打印所有生效的配置/数据/状态目录与文件路径\n  show                     打印脱敏后的生效配置（绝不输出明文密钥）\n  validate                 校验配置 Schema、0700/0600 权限与 SecretRef 可达性\n`,
    models: `用法：arbor models <subcommand> [options]\n\n查看与测试已配置的模型部署。\n\n子命令：\n  list                     列出已配置的模型部署、L3 徽章与默认项\n  test [deployment-id]     执行单次最小连通性探活\n`,
  },
  en: {
    open: `Usage: arbor open [path] [options]\n\nStart Arbor and open the Web workbench.\n\nOptions:\n      --no-browser         Start the server without opening a browser\n`,
    start: `Usage: arbor start [path] [options]\n\nStart the Arbor daemon (background by default).\n\nOptions:\n      --foreground         Run in the foreground (for systemd / supervisors)\n`,
    stop: `Usage: arbor stop [options]\n\nSend SIGTERM to the managed Arbor daemon and wait for shutdown.\n`,
    restart: `Usage: arbor restart [options]\n\nStop the managed daemon (if running) and start it again in the background.\n`,
    status: `Usage: arbor status [options]\n\nShow daemon status, port, data context, and state directory.\n`,
    logs: `Usage: arbor logs [options]\n\nView daemon log output.\n\nOptions:\n  -f, --follow             Follow log output\n  -n, --lines <N>          Number of trailing lines to show (default: 50)\n`,
    doctor: `Usage: arbor doctor [options]\n\nRun full readiness diagnostics (artifacts, data, sandbox, models, service).\n`,
    upgrade: `Usage: arbor upgrade [options]\n\nAuto-backup and upgrade local v1.0.0+ user database.\n\nOptions:\n      --check              Inspect upgrade readiness without modifying the database\n      --stop               Stop a running Arbor service before upgrading\n`,
    run: `Usage: arbor run [prompt...] [options]\n\nSubmit a headless prompt to the running Arbor daemon and stream tool traces and replies.\n\nOptions:\n      --prompt <text>      Task prompt (also accepted as positional args or stdin)\n      --project <id|name>  Target project (defaults to first open project)\n      --workspace <id|name>Target workspace (defaults to root workspace)\n      --mode <plan|ask|bypass>  Switch workspace permission mode before running\n      --wait / --no-wait   Wait for settlement (default: wait)\n      --timeout <seconds>  Max wait timeout in seconds (default: 300)\n      --url <http-url>     Explicit daemon base URL\n      --token <token>      Explicit bearer access token\n`,
    tui: `Usage: arbor tui [options]\n\nLaunch the interactive Arbor terminal workbench connected to a running daemon.\nSlash commands: /mode /workspaces /switch /attention /approve /reject /checkpoints /rewind /git /diff /verify /stop /help /quit.\n\nOptions:\n      --project <id|name>  Initial project\n      --workspace <id|name>Initial workspace\n      --mode <plan|ask|bypass>  Switch permission mode on connect\n      --url <http-url>     Explicit daemon base URL\n      --token <token>      Explicit bearer access token\n`,
    sandbox: `Usage: arbor sandbox <subcommand> [options]\n\nManage the local Linux sandbox environment.\n\nSubcommands:\n  status                   Quickly inspect Linux sandbox qualification status\n  check                    Run real Linux isolation checks (~10-15 seconds)\n  setup [--force]          Initialize or force-requalify the sandbox authority\n`,
    backup: `Usage: arbor backup <subcommand> [options]\n\nManage consistent user data backups and restores.\n\nSubcommands:\n  create <dir>             Create a DB + Blobs snapshot with SHA-256 manifest\n  verify <dir>             Verify backup integrity and checksums offline\n  restore <dir> --data-dir <new-dir>  Restore into a fresh directory\n  list                     List managed historical backup snapshots\n`,
    config: `Usage: arbor config <subcommand> [options]\n\nInspect and validate effective Arbor configuration.\n\nSubcommands:\n  path                     Print all effective config, data, and state paths\n  show                     Print redacted effective configuration (never raw secrets)\n  validate                 Validate schema, 0700/0600 permissions, and SecretRef reachability\n`,
    models: `Usage: arbor models <subcommand> [options]\n\nList and test configured model deployments.\n\nSubcommands:\n  list                     List configured deployments, L3 badges, and default\n  test [deployment-id]     Run a single minimal connectivity probe\n`,
  },
};

export const CLI_MESSAGE_CATALOG = {
  "zh-CN": {
    "cli.status.header": "Arbor 运行状态（数据目录：{dataDir}）",
    "cli.doctor.sandboxReady": "Linux 沙箱环境已就绪（{mode}）。",
    "cli.doctor.sandboxBlocked": "Linux 沙箱环境未就绪：{reason}",
    "cli.backup.created": "已创建一致性备份 {backupId}（校验和：{sha256}）。",
    "cli.upgrade.checking": "正在检查 Arbor {currentVersion} 升级包……",
    "cli.upgrade.aborted":
      "升级已安全中止，原数据库与备份 {backupId} 保持不变。",
    "cli.upgrade.completed": "已成功升级至 Arbor {targetVersion}。",
    ...EXTRA_KEYS["zh-CN"],
  },
  en: {
    "cli.status.header": "Arbor runtime status (data dir: {dataDir})",
    "cli.doctor.sandboxReady": "Linux sandbox environment is ready ({mode}).",
    "cli.doctor.sandboxBlocked":
      "Linux sandbox environment is blocked: {reason}",
    "cli.backup.created":
      "Created consistent backup {backupId} (sha256: {sha256}).",
    "cli.upgrade.checking":
      "Checking upgrade package for Arbor {currentVersion}...",
    "cli.upgrade.aborted":
      "Upgrade aborted safely; original database and backup {backupId} remain intact.",
    "cli.upgrade.completed": "Successfully upgraded to Arbor {targetVersion}.",
    ...EXTRA_KEYS.en,
  },
};

export const normalizeCliLocale = (raw) => {
  if (typeof raw !== "string") return "en";
  const normalized = raw.trim().toLowerCase();
  if (normalized.startsWith("zh")) return "zh-CN";
  return "en";
};

export const resolveCliLocale = (
  argv = process.argv.slice(2),
  env = process.env,
) => {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--lang" && typeof argv[i + 1] === "string") {
      return normalizeCliLocale(argv[i + 1]);
    }
    if (typeof arg === "string" && arg.startsWith("--lang=")) {
      return normalizeCliLocale(arg.slice("--lang=".length));
    }
  }
  const envLang = env.ARBOR_LANG ?? env.LC_ALL ?? env.LANG;
  return normalizeCliLocale(envLang);
};

export const formatCliMessage = (key, locale = "en", params = {}) => {
  const safeLocale = locale === "zh-CN" ? "zh-CN" : "en";
  const catalog = CLI_MESSAGE_CATALOG[safeLocale];
  const template = catalog[key] ?? CLI_MESSAGE_CATALOG.en[key] ?? String(key);
  return template.replace(/\{([A-Za-z0-9_]+)\}/gu, (match, name) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
};

export const formatCliHelp = (topic = "root", locale = "en") => {
  const safeLocale = locale === "zh-CN" ? "zh-CN" : "en";
  if (topic === "root" || !Object.hasOwn(SUBCOMMAND_HELP[safeLocale], topic)) {
    return formatCliMessage("cli.help.text", safeLocale);
  }
  return SUBCOMMAND_HELP[safeLocale][topic];
};

export const shouldUseColor = (stream = process.stdout, env = process.env) => {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.TERM === "dumb") return false;
  return Boolean(stream?.isTTY);
};

const CLI_VALUE_FLAGS = new Set([
  "--lang",
  "-p",
  "--port",
  "--data-dir",
  "-C",
  "--cd",
  "--project-root",
  "--from",
  "--to",
  "--db",
  "-c",
  "--config",
  "-n",
  "--lines",
  "--prompt",
  "--project",
  "--workspace",
  "--mode",
  "--timeout",
  "--url",
  "--token",
  "--actor",
]);

export const resolveCliCommand = (argv, commands) => {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== "string") continue;
    if (token === "--") break;
    if (CLI_VALUE_FLAGS.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    return commands.has(token) ? token : "open";
  }
  return "open";
};

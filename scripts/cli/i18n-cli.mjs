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
    "cli.backup.linuxOnly": "用户数据备份恢复目前仅支持 Linux。",
    "cli.backup.missingArgs":
      "请明确指定备份目录；恢复还需要 --data-dir 指定一个尚不存在的新目录。运行 arbor --help 查看用法。",
    "cli.backup.buildNotReady": "应用文件尚未准备好，请检查安装或构建错误。",
    "cli.backup.verified":
      "备份校验通过：{count} 个文件及数据库内容引用均已核对。",
    "cli.backup.restored":
      "数据已恢复至 {target}；{leases} 条旧运行租约已失效。",
    "cli.backup.restoreNote":
      "项目源码、模型凭据和沙箱授权文件需要另外恢复。保持原实例停止，配置模型后使用此数据目录启动 Arbor；启动时会执行正常恢复检查。",
    "cli.backup.failed":
      "备份/恢复未完成（{code}）。请停止 Arbor，检查目录、文件完整性和权限；已有目标目录不会被覆盖。",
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
    "cli.help.text": `Arbor — 长期运行项目工作区

用法：
  arbor [command] [options]

命令：
  open                   启动 Arbor 并打开应用（默认）
  start                  在后台启动 Arbor
  status                 显示 Arbor 运行状态
  stop                   停止本地 Arbor 服务
  doctor                 检查 Arbor 运行环境就绪状态
  upgrade                自动备份并升级本地 v1.0.0+ 用户数据库
  check-environment      运行 Linux 隔离/网络真实环境检查（约 3 分钟）
  install-environment    检查并安装本机 Linux 命令隔离环境
  reinstall-environment  在 Arbor 或 Provider 升级后重新资格化
  backup                 创建一致性用户数据备份（--to <目录>）
  verify-backup          校验备份完整性（--from <目录>）
  restore                从备份恢复到新数据目录（--from <目录> --data-dir <新目录>）

选项：
  --port <port>          本地 Web 端口（默认：8787）
  --data-dir <path>      本地数据目录（覆盖 ARBOR_DB）
  --project-root <path>  初始承认的项目目录
  --lang <zh-CN|en>      CLI 输出语言（zh-CN 或 en）
  --check                仅检查升级状态，不写入修改
  --stop                 若服务正在运行，先停止后再升级
  --no-open              启动但不自动打开浏览器
  --help                 显示帮助信息
  --version              显示 Arbor 版本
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
    "cli.backup.linuxOnly":
      "User data backup and restore currently support Linux only.",
    "cli.backup.missingArgs":
      "Specify backup directories explicitly; restore also requires --data-dir pointing to a non-existent directory. Run arbor --help for usage.",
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
    "cli.help.text": `Arbor — long-running project workspace

Usage:
  arbor [command] [options]

Commands:
  open                   Start Arbor and open the app (default)
  start                  Start Arbor in the background
  status                 Show whether Arbor is running
  stop                   Stop the local Arbor service
  doctor                 Check whether Arbor is ready to run
  upgrade                Auto-backup and upgrade local v1.0.0+ user database
  check-environment      Run real Linux isolation/network checks (about 3 minutes)
  install-environment    Check and install Linux command environment for this user
  reinstall-environment  Requalify after an Arbor/provider upgrade; keep the previous authority
  backup                 Create a consistent user data backup (--to <dir>)
  verify-backup          Verify backup integrity (--from <dir>)
  restore                Restore backup to a new data directory (--from <dir> --data-dir <new-dir>)

Options:
  --port <port>          Local web port (default: 8787)
  --data-dir <path>      Local data directory (overrides ARBOR_DB)
  --project-root <path>  Directory admitted as the project files Profile
  --lang <zh-CN|en>      CLI output language (zh-CN or en)
  --check                Inspect upgrade readiness without modifying the database
  --stop                 Stop a running Arbor service before upgrading
  --no-open              Start without opening a browser
  --help                 Show this help
  --version              Show the Arbor version
`,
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

const CLI_VALUE_FLAGS = new Set([
  "--lang",
  "--port",
  "--data-dir",
  "--project-root",
  "--from",
  "--to",
  "--db",
  "--config",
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

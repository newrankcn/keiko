import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  STORAGE_ERROR_CODES,
  KeikoStorageError,
  isValidAgentId,
  normalizeAgentId,
  type SessionStoragePathResolver,
} from '@keiko/protocol'

/**
 * Gateway 宿主应用使用的结构化存储路径集合
 */
export interface StoragePaths {
  /** 数据根目录（绝对路径） */
  dataRoot: string
  /** Agent 可编辑提示词目录。 */
  agentsPath: string
  /** 扩展安装产物与私有数据目录。 */
  extensionsPath: string
  /** 数据目录 */
  dataPath: string
  /** 配置文件目录 */
  configPath: string
  /** 日志目录 */
  logsPath: string
  /** 缓存目录 */
  cachePath: string
  /** 运行时目录 */
  runtimePath: string
  /** 仅在启动受管浏览器时创建，不纳入业务备份。 */
  browserProfilePath: string
  /** 仅在在线安装内置托管浏览器时创建，不纳入业务备份。 */
  browserInstallPath: string
  /** 只保存本实例受管浏览器占用记录。 */
  browserRuntimePath: string
  /** 全局 SQLite 数据库文件绝对路径。 */
  dbPath: string
  /** 应用配置文件路径 */
  settingsFilePath: string
  /** 模型供应商凭据文件；与非敏感应用配置物理隔离。 */
  modelCredentialsFilePath: string
  /** 实例级保险库盐与包装 UVK；记录密文保存在全局业务库。 */
  vaultConfigFilePath: string
  /** MCP Server、凭据与 Agent 绑定配置文件。 */
  mcpConfigFilePath: string
  /** MCP OAuth 运行态文件（Token、DCR 客户端与发现缓存）；与静态 mcp.json 物理分离。 */
  mcpOAuthFilePath: string
  /** 消息渠道账号凭据文件；与非敏感渠道配置物理隔离。 */
  channelCredentialsFilePath: string
  /** 诊断日志文件路径 */
  logFilePath: string
  /** 单实例锁文件路径 */
  lockFilePath: string
}

export interface ResolveStorageOptions {
  /** 显式指定的数据根目录 */
  dataRoot?: string
  /** 显式指定的 SQLite 数据库路径 */
  dbPath?: string
  /** 显式指定的运行环境（未指定则读取 KEIKO_ENV） */
  env?: string
}

/** 单个 Agent 的持久化目录；提示词、SQLite 和 Pi 会话共同归属该目录。 */
export interface AgentStoragePaths {
  agentId: string
  agentDirectory: string
  databasePath: string
  sessionsDirectory: string
}

const SESSION_DIRECTORY_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/** 只解析规范路径，目录创建与真实路径校验由 prepareAgentStorageDirectories 执行。 */
export function resolveAgentStoragePaths(paths: StoragePaths, agentId: string): AgentStoragePaths {
  const normalized = normalizeAgentId(agentId)
  const agentDirectory = path.join(paths.agentsPath, normalized)
  return {
    agentId: normalized,
    agentDirectory,
    databasePath: path.join(agentDirectory, 'agent.sqlite'),
    sessionsDirectory: path.join(agentDirectory, 'sessions'),
  }
}

/**
 * 只读扫描固定目录下的 Agent 数据库，按规范 ID 排序；无数据库的档案目录跳过。
 * 根目录不存在时返回空列表；符号链接、非法目录 ID 或非常规数据库文件拒绝访问。
 */
export function discoverAgentDatabases(paths: StoragePaths, excluded: ReadonlySet<string> = new Set()): AgentStoragePaths[] {
  let entries: fs.Dirent[]
  try {
    const stat = fs.lstatSync(paths.agentsPath)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
        `Agent storage root must be a real directory: ${paths.agentsPath}`)
    }
    entries = fs.readdirSync(paths.agentsPath, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const databases: AgentStoragePaths[] = []
  for (const entry of entries) {
    if (excluded.has(entry.name)) continue
    if (entry.isSymbolicLink()) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
        `Agent directory must not be a symbolic link: ${entry.name}`)
    }
    if (!entry.isDirectory()) continue
    const databasePath = path.join(paths.agentsPath, entry.name, 'agent.sqlite')
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(databasePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (!isValidAgentId(entry.name) || normalizeAgentId(entry.name) !== entry.name ||
        !stat.isFile() || stat.isSymbolicLink()) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
        `Agent database path is invalid: ${databasePath}`)
    }
    databases.push(resolveAgentStoragePaths(paths, entry.name))
  }
  return databases.sort((left, right) => Buffer.compare(Buffer.from(left.agentId), Buffer.from(right.agentId)))
}

/** Session ID 只能构成一个目录段，不能从可编码的 SessionKey 直接拼入文件路径。 */
export function resolveSessionStorageDirectory(
  paths: StoragePaths,
  agentId: string,
  sessionId: string,
): string {
  if (!SESSION_DIRECTORY_NAME.test(sessionId) || sessionId.length > 200) {
    throw Object.assign(new Error('Session id is not a safe directory name'), {
      code: 'INVALID_ARGUMENTS',
    })
  }
  const agent = resolveAgentStoragePaths(paths, agentId)
  const directory = path.join(agent.sessionsDirectory, sessionId)
  for (const candidate of [
    paths.dataRoot, paths.agentsPath, agent.agentDirectory,
    agent.sessionsDirectory, directory,
  ]) {
    try {
      const stat = fs.lstatSync(candidate)
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new KeikoStorageError(
          STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
          `Session storage path must be a real directory: ${candidate}`,
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return directory
}

/** Pi Runtime 所用的宿主路径提供器，不改变既有共享 data/pi 设置目录。 */
export function createSessionStoragePathResolver(paths: StoragePaths): SessionStoragePathResolver {
  return {
    agentDirectory: (agentId) => resolveAgentStoragePaths(paths, agentId).agentDirectory,
    sessionDirectory: (agentId, sessionId) =>
      resolveSessionStorageDirectory(paths, agentId, sessionId),
    piSettingsDirectory: () => path.join(paths.dataPath, 'pi'),
  }
}

/** 创建 Agent 目录并拒绝符号链接、大小写歧义或外部数据库文件。 */
export function prepareAgentStorageDirectories(paths: StoragePaths, agentId: string): AgentStoragePaths {
  const resolved = resolveAgentStoragePaths(paths, agentId)
  ensureRealDirectory(paths.dataRoot)
  ensureRealDirectory(paths.agentsPath)
  const conflicting = fs.readdirSync(paths.agentsPath)
    .find((entry) => entry.toLowerCase() === resolved.agentId && entry !== resolved.agentId)
  if (conflicting) {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
      `Agent directory has a case-conflicting name: ${conflicting}`,
    )
  }
  ensureRealDirectory(resolved.agentDirectory)
  ensureRealDirectory(resolved.sessionsDirectory)
  const relative = path.relative(fs.realpathSync(paths.dataRoot), fs.realpathSync(resolved.agentDirectory))
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
      `Agent directory escapes data root: ${resolved.agentDirectory}`,
    )
  }
  try {
    const stat = fs.lstatSync(resolved.databasePath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
        `Agent database must be a regular file: ${resolved.databasePath}`,
      )
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return resolved
}

/**
 * 启动时为未配置 workspace 的 Agent 创建并返回真实默认工作目录；调用方须持有实例锁。
 * 目录按规范小写 Agent ID 划分，非法 ID 抛出 INVALID_ARGUMENTS；复用时保留内容并收紧 POSIX 权限为 0700。
 * 符号链接、文件占位或大小写冲突抛出 STORAGE_IDENTITY_MISMATCH；权限不足抛出
 * STORAGE_PERMISSION_DENIED，其他目录初始化失败抛出 STORAGE_HOME_INVALID。
 */
export function prepareAgentWorkingDirectory(paths: StoragePaths, agentId: string): string {
  const normalized = normalizeAgentId(agentId)
  const workspaceRoot = path.join(paths.dataRoot, 'workspace')
  const directory = path.join(workspaceRoot, normalized)
  try {
    ensureRealDirectory(paths.dataRoot)
    for (const target of [workspaceRoot, directory]) {
      const name = path.basename(target)
      const conflicting = fs.readdirSync(path.dirname(target))
        .find((entry) => entry.toLowerCase() === name && entry !== name)
      if (conflicting) {
        throw new KeikoStorageError(
          STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
          `Agent working directory has a case-conflicting name: ${path.join(path.dirname(target), conflicting)}`,
        )
      }
      ensureRealDirectory(target)
    }
    verifyDirectoryWritable(directory)
    return fs.realpathSync(directory)
  } catch (error) {
    if (error instanceof KeikoStorageError) throw error
    const code = (error as NodeJS.ErrnoException).code
    throw new KeikoStorageError(
      code === 'EACCES' || code === 'EPERM'
        ? STORAGE_ERROR_CODES.STORAGE_PERMISSION_DENIED
        : STORAGE_ERROR_CODES.STORAGE_HOME_INVALID,
      `Failed to initialize Agent working directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function ensureRealDirectory(directory: string): void {
  try {
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
        `Storage path must be a real directory: ${directory}`,
      )
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    fs.mkdirSync(directory, { mode: 0o700 })
  }
  ensureDirectoryPermissions(directory)
}

/**
 * 展开波浪号 ~ 到用户主目录
 */
export function expandTilde(inputPath: string): string {
  if (inputPath === '~') {
    return os.homedir()
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2))
  }
  return inputPath
}

/** 解析当前服务账号的用户主目录真实路径；无法解析符号链接时回退原始 homedir。 */
export function resolveHomeDirectory(): string {
  const home = os.homedir()
  try {
    return fs.realpathSync(home)
  } catch {
    return home
  }
}

/**
 * 确保目录存在并在 POSIX 平台施加 0700 权限
 */
export function ensureDirectoryPermissions(dirPath: string): void {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
    }
    // 在 POSIX 平台上显式设定 0700，避免受系统 umask 限制
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(dirPath, 0o700)
      } catch (chmodErr: any) {
        if (chmodErr.code === 'EACCES' || chmodErr.code === 'EPERM') {
          throw new KeikoStorageError(
            STORAGE_ERROR_CODES.STORAGE_PERMISSION_DENIED,
            `Permission denied setting mode 0700 on directory: ${dirPath}`,
          )
        }
        throw chmodErr
      }
    }
  } catch (err: any) {
    if (err instanceof KeikoStorageError) {
      throw err
    }
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_PERMISSION_DENIED,
        `Permission denied accessing directory: ${dirPath}`,
      )
    }
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_HOME_INVALID,
      `Failed to create or access directory: ${dirPath}. Reason: ${err.message}`,
    )
  }
}

/**
 * 检查目录是否具有写权限
 */
export function verifyDirectoryWritable(dirPath: string): void {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK)
  } catch {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_PERMISSION_DENIED,
      `Directory is not writable: ${dirPath}`,
    )
  }
}

/**
 * 解析并校验 Keiko 存储路径
 * 严格按照规格第 5 节与 9.3 节要求：
 * 1. 显式 dataRoot -> KEIKO_HOME -> KEIKO_ENV 默认值（~/.keiko 或 ~/.keiko-dev）；
 * 2. KEIKO_ENV 只接受 production / development，其他值抛出 STORAGE_HOME_INVALID；
 * 3. 显式 dbPath -> DB_PATH -> <dataRoot>/data/keiko.sqlite；
 * 4. 创建目录并应用 POSIX 0700 权限。
 */
export function resolveStoragePaths(options: ResolveStorageOptions = {}): StoragePaths {
  // 1. 环境校验
  const envRaw = options.env !== undefined ? options.env : process.env.KEIKO_ENV
  let isDev = false
  if (envRaw === undefined || envRaw === '' || envRaw === 'production') {
    isDev = false
  } else if (envRaw === 'development') {
    isDev = true
  } else {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_HOME_INVALID,
      `Invalid KEIKO_ENV="${envRaw}". Must be "production", "development" or unset.`,
    )
  }

  // 2. 数据根目录优先级
  const rawDataRoot = options.dataRoot || process.env.KEIKO_HOME
  let resolvedDataRoot: string
  if (rawDataRoot) {
    const expanded = expandTilde(rawDataRoot.trim())
    if (!expanded) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_HOME_INVALID,
        `KEIKO_HOME or dataRoot cannot be empty`,
      )
    }
    resolvedDataRoot = path.resolve(expanded)
  } else {
    const defaultDirName = isDev ? '.keiko-dev' : '.keiko'
    resolvedDataRoot = path.join(os.homedir(), defaultDirName)
  }

  // 3. 子目录布局
  const extensionsPath = path.join(resolvedDataRoot, 'extensions')
  const dataPath = path.join(resolvedDataRoot, 'data')
  const configPath = path.join(resolvedDataRoot, 'config')
  const logsPath = path.join(resolvedDataRoot, 'logs')
  const cachePath = path.join(resolvedDataRoot, 'cache')
  const runtimePath = path.join(resolvedDataRoot, 'runtime')

  // 4. SQLite 文件优先级：显式 dbPath -> DB_PATH -> <dataPath>/keiko.sqlite
  let finalDbPath: string
  const rawDbPath = options.dbPath !== undefined ? options.dbPath : process.env.DB_PATH
  if (rawDbPath) {
    if (rawDbPath === ':memory:') {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_HOME_INVALID,
        'Agent storage requires a disk SQLite path.',
      )
    }
    finalDbPath = path.resolve(expandTilde(rawDbPath.trim()))
  } else {
    finalDbPath = path.join(dataPath, 'keiko.sqlite')
  }

  return {
    dataRoot: resolvedDataRoot,
    agentsPath: path.join(resolvedDataRoot, 'agents'),
    extensionsPath,
    dataPath,
    configPath,
    logsPath,
    cachePath,
    runtimePath,
    browserProfilePath: path.join(resolvedDataRoot, 'browser', 'profile'),
    browserInstallPath: path.join(resolvedDataRoot, 'browser', 'installed'),
    browserRuntimePath: path.join(runtimePath, 'browser'),
    dbPath: finalDbPath,
    settingsFilePath: path.join(resolvedDataRoot, 'keiko.json'),
    modelCredentialsFilePath: path.join(configPath, 'model-credentials.json'),
    vaultConfigFilePath: path.join(configPath, 'vault.json'),
    mcpConfigFilePath: path.join(resolvedDataRoot, 'mcp.json'),
    mcpOAuthFilePath: path.join(configPath, 'mcp-oauth.json'),
    channelCredentialsFilePath: path.join(configPath, 'channel-credentials.json'),
    logFilePath: path.join(logsPath, 'keiko.log'),
    lockFilePath: path.join(runtimePath, 'keiko.lock'),
  }
}

/**
 * 初始化并校验持久化目录树结构（规格 6 节）
 * 为磁盘存储集合创建数据根和必要子目录。
 */
export function initializeStorageDirectories(paths: StoragePaths): void {
  // 依次建立根目录及各子目录，并施加 0700 权限
  ensureDirectoryPermissions(paths.dataRoot)
  verifyDirectoryWritable(paths.dataRoot)

  ensureDirectoryPermissions(paths.extensionsPath)
  ensureDirectoryPermissions(paths.dataPath)
  ensureDirectoryPermissions(paths.configPath)
  ensureDirectoryPermissions(paths.logsPath)
  ensureDirectoryPermissions(paths.cachePath)
  ensureDirectoryPermissions(paths.runtimePath)

  // 校验必须可写
  verifyDirectoryWritable(paths.extensionsPath)
  verifyDirectoryWritable(paths.dataPath)
  verifyDirectoryWritable(paths.runtimePath)
}

import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { validateSubRootList } from './security.js'

/** 项目 ID 命名规则（供配置文件与 Web 面板共同校验） */
export const PROJECT_ID_REGEX = /^[a-z0-9][a-z0-9-_]{1,63}$/

/** 单个受管代码项目的配置结构 */
export const ProjectConfigSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(PROJECT_ID_REGEX, '项目 id 仅支持小写字母、数字、中划线和下划线（长度 2~64）'),
  name: z.string().trim().min(1, '项目名称不能为空'),
  root: z.string().trim().min(1, '项目根目录不能为空'),
  stack: z.string().trim().min(1, '技术栈说明不能为空'),
  description: z.string().trim().optional().default(''),
  docsRoots: z.array(z.string().trim().min(1)).default(['docs/api']),
  codeRoots: z.array(z.string().trim().min(1)).min(1, '至少配置一个 codeRoots'),
  enableMcp: z.boolean().default(true),
  enableA2a: z.boolean().default(true),
})

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>

export type ProjectRuntimeStatus = 'ready' | 'unavailable'

export interface ProjectRuntimeEntry extends ProjectConfig {
  status: ProjectRuntimeStatus
  statusError: string | null
}

/** projects.config.json 整体校验结构 */
export const ProjectsFileSchema = z.object({
  projects: z.array(ProjectConfigSchema),
})

/** 运行时完整配置 */
export interface AppConfig {
  host: string
  port: number
  authToken: string
  adminAllowRemote: boolean
  adminAuthToken: string
  maxMcpHops: number
  projectsConfigPath: string
  tokensConfigPath: string
  auditLogFilePath: string
  scanCacheTtlMs: number
  projects: ProjectRuntimeEntry[]
}

const DEFAULT_TOKEN_PLACEHOLDER = 'replace-with-strong-random-token'

/**
 * 解析 .env 文件内容并注入到未设置的 process.env 变量中
 */
export function loadDotEnvFile(envFilePath: string): void {
  if (!fs.existsSync(envFilePath)) {
    return
  }
  const raw = fs.readFileSync(envFilePath, 'utf8')
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    const eqIndex = trimmed.indexOf('=')
    if (eqIndex <= 0) {
      continue
    }
    const key = trimmed.slice(0, eqIndex).trim()
    let value = trimmed.slice(eqIndex + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
}

const BooleanFlagSchema = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((val) => {
    if (typeof val === 'boolean') return val
    if (typeof val === 'string') {
      return ['true', '1', 'yes', 'on'].includes(val.trim().toLowerCase())
    }
    return false
  })

const EnvSchema = z.object({
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3840),
  MCP_AUTH_TOKEN: z
    .string()
    .min(16, 'MCP_AUTH_TOKEN 长度至少为 16 个字符')
    .refine((val) => val !== DEFAULT_TOKEN_PLACEHOLDER, {
      message: '禁止使用默认占位符 MCP_AUTH_TOKEN，请先在 .env 中设置随机强密钥',
    }),
  MAX_MCP_HOPS: z.coerce.number().int().min(1).max(10).default(2),
  ADMIN_ALLOW_REMOTE: BooleanFlagSchema,
  ADMIN_AUTH_TOKEN: z.string().optional().default(''),
  PROJECTS_CONFIG: z.string().min(1).default('./projects.config.json'),
  TOKENS_CONFIG: z.string().min(1).default('./tokens.config.json'),
  AUDIT_LOG_FILE: z.string().optional().default(''),
  SCAN_CACHE_TTL_MS: z.coerce.number().int().min(0).max(60000).default(4000),
})

/**
 * 强校验并规范化单个项目配置（供面板增改实时拦截非法路径）
 */
export function normalizeValidatedProject(raw: ProjectConfig): ProjectRuntimeEntry {
  const docsRoots = validateSubRootList(raw.docsRoots, 'docsRoots')
  const codeRoots = validateSubRootList(raw.codeRoots, 'codeRoots')
  if (codeRoots.length === 0) {
    throw new Error(`项目 ${raw.id} 至少需要一个有效的 codeRoots`)
  }
  const resolvedRoot = path.resolve(raw.root)
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`项目 ${raw.id} 的根目录不存在或不是目录：${resolvedRoot}`)
  }
  return {
    ...raw,
    docsRoots,
    codeRoots,
    root: fs.realpathSync(resolvedRoot),
    status: 'ready',
    statusError: null,
  }
}

/**
 * 容错规范化启动配置中的单个项目：白名单规则必须合法，但磁盘目录失效时仅降级该项目而非拖垮整个网关
 */
export function normalizeProjectAtStartup(raw: ProjectConfig): ProjectRuntimeEntry {
  const docsRoots = validateSubRootList(raw.docsRoots, `${raw.id}.docsRoots`)
  const codeRoots = validateSubRootList(raw.codeRoots, `${raw.id}.codeRoots`)
  if (codeRoots.length === 0) {
    throw new Error(`项目 ${raw.id} 至少需要一个有效的 codeRoots`)
  }

  const resolvedRoot = path.resolve(raw.root)
  try {
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      return {
        ...raw,
        docsRoots,
        codeRoots,
        root: resolvedRoot,
        status: 'unavailable',
        statusError: `项目根目录不存在或不是目录：${resolvedRoot}`,
      }
    }
    return {
      ...raw,
      docsRoots,
      codeRoots,
      root: fs.realpathSync(resolvedRoot),
      status: 'ready',
      statusError: null,
    }
  } catch (err) {
    return {
      ...raw,
      docsRoots,
      codeRoots,
      root: resolvedRoot,
      status: 'unavailable',
      statusError: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * 加载并校验应用配置
 */
export function loadConfig(baseDir = process.cwd()): AppConfig {
  loadDotEnvFile(path.resolve(baseDir, '.env'))

  const parsedEnv = EnvSchema.safeParse({
    HOST: process.env.HOST,
    PORT: process.env.PORT,
    MCP_AUTH_TOKEN: process.env.MCP_AUTH_TOKEN,
    MAX_MCP_HOPS: process.env.MAX_MCP_HOPS,
    ADMIN_ALLOW_REMOTE: process.env.ADMIN_ALLOW_REMOTE,
    ADMIN_AUTH_TOKEN: process.env.ADMIN_AUTH_TOKEN,
    PROJECTS_CONFIG: process.env.PROJECTS_CONFIG,
    TOKENS_CONFIG: process.env.TOKENS_CONFIG,
    AUDIT_LOG_FILE: process.env.AUDIT_LOG_FILE,
    SCAN_CACHE_TTL_MS: process.env.SCAN_CACHE_TTL_MS,
  })

  if (!parsedEnv.success) {
    const details = parsedEnv.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`环境变量校验失败：${details}`)
  }

  const adminAuthToken = parsedEnv.data.ADMIN_AUTH_TOKEN.trim()
  if (parsedEnv.data.ADMIN_ALLOW_REMOTE && adminAuthToken.length < 12) {
    throw new Error(
      '开启 ADMIN_ALLOW_REMOTE=true 时必须配置至少 12 字符的 ADMIN_AUTH_TOKEN，禁止远程无鉴权暴露管理面板',
    )
  }

  const projectsConfigPath = path.resolve(baseDir, parsedEnv.data.PROJECTS_CONFIG)
  if (!fs.existsSync(projectsConfigPath)) {
    throw new Error(`未找到项目配置文件：${projectsConfigPath}`)
  }

  const rawJson = fs.readFileSync(projectsConfigPath, 'utf8')
  const parsedProjects = ProjectsFileSchema.safeParse(JSON.parse(rawJson))
  if (!parsedProjects.success) {
    const details = parsedProjects.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ')
    throw new Error(`项目配置文件校验失败：${details}`)
  }

  const seenIds = new Set<string>()
  for (const proj of parsedProjects.data.projects) {
    if (seenIds.has(proj.id)) {
      throw new Error(`项目配置文件存在重复的项目 ID：${proj.id}`)
    }
    seenIds.add(proj.id)
  }

  const projects = parsedProjects.data.projects.map(normalizeProjectAtStartup)
  const tokensConfigPath = path.resolve(baseDir, parsedEnv.data.TOKENS_CONFIG)
  const auditLogFilePath = parsedEnv.data.AUDIT_LOG_FILE.trim()
    ? path.resolve(baseDir, parsedEnv.data.AUDIT_LOG_FILE.trim())
    : ''

  return {
    host: parsedEnv.data.HOST,
    port: parsedEnv.data.PORT,
    authToken: parsedEnv.data.MCP_AUTH_TOKEN,
    adminAllowRemote: parsedEnv.data.ADMIN_ALLOW_REMOTE,
    adminAuthToken,
    maxMcpHops: parsedEnv.data.MAX_MCP_HOPS,
    projectsConfigPath,
    tokensConfigPath,
    auditLogFilePath,
    scanCacheTtlMs: parsedEnv.data.SCAN_CACHE_TTL_MS,
    projects,
  }
}

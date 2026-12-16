import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import {
  ProjectConfigSchema,
  normalizeProjectAtStartup,
  normalizeValidatedProject,
  type ProjectConfig,
  type ProjectRuntimeEntry,
} from './config.js'
import {
  hashTokenSha256,
  maskToken,
  timingSafeCompareStrings,
  validateSubRootList,
  type ClientTokenIdentity,
} from './security.js'

export interface AddProjectInput {
  id: string
  name: string
  root: string
  stack: string
  description?: string
  docsRoots?: string[]
  codeRoots: string[]
  enableMcp?: boolean
  enableA2a?: boolean
}

export interface UpdateProjectPatch {
  name?: string
  root?: string
  stack?: string
  description?: string
  docsRoots?: string[]
  codeRoots?: string[]
  enableMcp?: boolean
  enableA2a?: boolean
}

export interface ProbeProjectResult {
  exists: boolean
  root: string
  suggestedId: string
  suggestedName: string
  suggestedStack: string
  suggestedDescription: string
  detectedDocsRoots: string[]
  detectedCodeRoots: string[]
}

export interface AuditLogEntry {
  id: string
  timestamp: string
  protocol: 'MCP' | 'A2A'
  remoteIp: string
  clientName: string
  action: string
  projectId: string | null
  statusCode: number
  ok: boolean
  errorMessage: string | null
  durationMs: number
  summary: string
  paramsSummary?: string
}

export interface NamedTokenRecord {
  id: string
  name: string
  tokenHash: string
  tokenPreview: string
  allowedProjects: string[] | '*'
  allowMcp: boolean
  allowA2a: boolean
  enabled: boolean
  createdAt: string
  lastUsedAt: string | null
}

const NamedTokenSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  tokenHash: z.string().min(16),
  tokenPreview: z.string().min(4),
  allowedProjects: z.union([z.literal('*'), z.array(z.string().min(1))]),
  allowMcp: z.boolean().default(true),
  allowA2a: z.boolean().default(true),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable().default(null),
})

const TokensFileSchema = z.object({
  tokens: z.array(NamedTokenSchema),
})

const CANDIDATE_DOCS_ROOTS = [
  'docs/api',
  'docs/openapi',
  'docs',
  'doc/api',
  'doc',
  'openapi',
  'swagger',
  'api-docs',
  'schemas',
]
const CANDIDATE_CODE_ROOTS = [
  // 前端 / Node / 通用
  'app/api',
  'server/api',
  'app/types',
  'app/services',
  'src/api',
  'src/routes',
  'src/routers',
  'src/controllers',
  'src/handlers',
  'src/services',
  'src/types',
  'src/models',
  'src/schemas',
  'src/dto',
  'shared/types',
  'tests/api',
  'tests/openapi',
  // Go / Python / Java / Rust / C# / Proto
  'api',
  'types',
  'cmd',
  'internal',
  'pkg',
  'app/routers',
  'app/schemas',
  'app/models',
  'routers',
  'handlers',
  'controllers',
  'models',
  'schemas',
  'proto',
  'src/main/java',
  'src/main/kotlin',
  'src/main/resources',
  'Controllers',
  'Models',
  'Services',
]
const FALLBACK_TOP_CODE_ROOTS = ['src', 'app', 'lib', 'core']

function cloneRuntimeEntry(entry: ProjectRuntimeEntry): ProjectRuntimeEntry {
  return {
    ...entry,
    docsRoots: [...entry.docsRoots],
    codeRoots: [...entry.codeRoots],
  }
}

function stripRuntimeFields(entry: ProjectRuntimeEntry): ProjectConfig {
  return {
    id: entry.id,
    name: entry.name,
    root: entry.root,
    stack: entry.stack,
    description: entry.description,
    docsRoots: [...entry.docsRoots],
    codeRoots: [...entry.codeRoots],
    enableMcp: entry.enableMcp,
    enableA2a: entry.enableA2a,
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmpPath, filePath)
}

/**
 * 动态项目存储与原子持久化管理器（变更对 MCP 与 A2A 实时热生效）
 */
export class ProjectStore {
  private projects: ProjectRuntimeEntry[]
  private readonly configFilePath: string

  constructor(initialProjects: Array<ProjectConfig | ProjectRuntimeEntry>, configFilePath: string) {
    this.projects = initialProjects.map((p) =>
      'status' in p
        ? cloneRuntimeEntry(p)
        : normalizeProjectAtStartup(p),
    )
    this.configFilePath = configFilePath
  }

  listAll(): ProjectRuntimeEntry[] {
    return this.projects.map(cloneRuntimeEntry)
  }

  listReady(): ProjectRuntimeEntry[] {
    return this.projects.filter((p) => p.status === 'ready').map(cloneRuntimeEntry)
  }

  listMcpEnabled(allowedProjects: string[] | '*' = '*'): ProjectRuntimeEntry[] {
    return this.projects
      .filter(
        (p) =>
          p.status === 'ready' &&
          p.enableMcp &&
          (allowedProjects === '*' || allowedProjects.includes(p.id)),
      )
      .map(cloneRuntimeEntry)
  }

  listA2aEnabled(allowedProjects: string[] | '*' = '*'): ProjectRuntimeEntry[] {
    return this.projects
      .filter(
        (p) =>
          p.status === 'ready' &&
          p.enableA2a &&
          (allowedProjects === '*' || allowedProjects.includes(p.id)),
      )
      .map(cloneRuntimeEntry)
  }

  getById(id: string): ProjectRuntimeEntry | undefined {
    const found = this.projects.find((p) => p.id === id)
    return found ? cloneRuntimeEntry(found) : undefined
  }

  /**
   * 重新检测所有项目根目录状态（用于离线项目恢复后的热恢复）
   */
  revalidateAll(): ProjectRuntimeEntry[] {
    this.projects = this.projects.map((p) => normalizeProjectAtStartup(stripRuntimeFields(p)))
    return this.listAll()
  }

  private persist(): void {
    atomicWriteJson(this.configFilePath, {
      projects: this.projects.map(stripRuntimeFields),
    })
  }

  addProject(input: AddProjectInput): ProjectRuntimeEntry {
    const parsed = ProjectConfigSchema.parse({
      ...input,
      docsRoots: validateSubRootList(input.docsRoots ?? ['docs/api'], 'docsRoots'),
      codeRoots: validateSubRootList(input.codeRoots, 'codeRoots'),
    })

    if (this.projects.some((p) => p.id === parsed.id)) {
      throw new Error(`项目 ID "${parsed.id}" 已存在`)
    }

    const normalized = normalizeValidatedProject(parsed)
    this.projects = [...this.projects, normalized]
    this.persist()
    return cloneRuntimeEntry(normalized)
  }

  updateProject(id: string, patch: UpdateProjectPatch): ProjectRuntimeEntry {
    const idx = this.projects.findIndex((p) => p.id === id)
    if (idx === -1) {
      throw new Error(`未找到项目：${id}`)
    }

    const current = this.projects[idx]
    const mergedRaw = ProjectConfigSchema.parse({
      id: current.id,
      name: patch.name ?? current.name,
      root: patch.root ?? current.root,
      stack: patch.stack ?? current.stack,
      description: patch.description ?? current.description,
      docsRoots:
        patch.docsRoots !== undefined
          ? validateSubRootList(patch.docsRoots, 'docsRoots')
          : current.docsRoots,
      codeRoots:
        patch.codeRoots !== undefined
          ? validateSubRootList(patch.codeRoots, 'codeRoots')
          : current.codeRoots,
      enableMcp: patch.enableMcp ?? current.enableMcp,
      enableA2a: patch.enableA2a ?? current.enableA2a,
    })

    const isOnlyToggle =
      patch.name === undefined &&
      patch.root === undefined &&
      patch.stack === undefined &&
      patch.description === undefined &&
      patch.docsRoots === undefined &&
      patch.codeRoots === undefined

    const normalized = isOnlyToggle
      ? normalizeProjectAtStartup(mergedRaw)
      : normalizeValidatedProject(mergedRaw)

    const next = [...this.projects]
    next[idx] = normalized
    this.projects = next
    this.persist()
    return cloneRuntimeEntry(normalized)
  }

  toggleProtocol(id: string, protocol: 'mcp' | 'a2a', enabled: boolean): ProjectRuntimeEntry {
    return this.updateProject(
      id,
      protocol === 'mcp' ? { enableMcp: enabled } : { enableA2a: enabled },
    )
  }

  deleteProject(id: string): { deletedId: string } {
    const exists = this.projects.some((p) => p.id === id)
    if (!exists) {
      throw new Error(`未找到项目：${id}`)
    }
    this.projects = this.projects.filter((p) => p.id !== id)
    this.persist()
    return { deletedId: id }
  }
}

/**
 * 多具名 Token 管理器（持久化存储 SHA-256 哈希，不保存明文）
 */
export class TokenStore {
  private readonly filePath: string
  private tokens: NamedTokenRecord[] = []
  private readonly lastPersistByTokenId = new Map<string, number>()
  private readonly persistThrottleMs = 30_000

  constructor(filePath: string) {
    this.filePath = filePath
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) {
      this.tokens = []
      return
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
      const parsed = TokensFileSchema.safeParse(raw)
      if (parsed.success) {
        this.tokens = parsed.data.tokens
      }
    } catch {
      this.tokens = []
    }
  }

  private persist(): void {
    if (!this.filePath) return
    atomicWriteJson(this.filePath, { tokens: this.tokens })
  }

  list(): Array<Omit<NamedTokenRecord, 'tokenHash'>> {
    return this.tokens.map(({ tokenHash: _omit, ...rest }) => ({
      ...rest,
      allowedProjects: rest.allowedProjects === '*' ? '*' : [...rest.allowedProjects],
    }))
  }

  create(input: {
    name: string
    allowedProjects?: string[] | '*'
    allowMcp?: boolean
    allowA2a?: boolean
  }): { record: Omit<NamedTokenRecord, 'tokenHash'>; plainToken: string } {
    const cleanName = input.name.trim()
    if (!cleanName) {
      throw new Error('Token 名称不能为空')
    }
    const plainToken = `ccm_${crypto.randomBytes(24).toString('hex')}`
    const record: NamedTokenRecord = {
      id: `tok_${crypto.randomBytes(6).toString('hex')}`,
      name: cleanName,
      tokenHash: hashTokenSha256(plainToken),
      tokenPreview: maskToken(plainToken),
      allowedProjects:
        input.allowedProjects === '*' || !input.allowedProjects?.length
          ? '*'
          : Array.from(new Set(input.allowedProjects.map((s) => s.trim()).filter(Boolean))),
      allowMcp: input.allowMcp ?? true,
      allowA2a: input.allowA2a ?? true,
      enabled: true,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    }
    this.tokens = [record, ...this.tokens]
    this.persist()
    const { tokenHash: _omit, ...safeRecord } = record
    return { record: safeRecord, plainToken }
  }

  update(
    id: string,
    patch: {
      name?: string
      allowedProjects?: string[] | '*'
      allowMcp?: boolean
      allowA2a?: boolean
      enabled?: boolean
    },
  ): Omit<NamedTokenRecord, 'tokenHash'> {
    const idx = this.tokens.findIndex((t) => t.id === id)
    if (idx === -1) {
      throw new Error(`未找到 Token：${id}`)
    }
    const current = this.tokens[idx]
    const updated: NamedTokenRecord = {
      ...current,
      name: patch.name !== undefined ? patch.name.trim() || current.name : current.name,
      allowedProjects:
        patch.allowedProjects !== undefined
          ? patch.allowedProjects === '*' || patch.allowedProjects.length === 0
            ? '*'
            : Array.from(new Set(patch.allowedProjects.map((s) => s.trim()).filter(Boolean)))
          : current.allowedProjects,
      allowMcp: patch.allowMcp ?? current.allowMcp,
      allowA2a: patch.allowA2a ?? current.allowA2a,
      enabled: patch.enabled ?? current.enabled,
    }
    const next = [...this.tokens]
    next[idx] = updated
    this.tokens = next
    this.persist()
    const { tokenHash: _omit, ...safe } = updated
    return safe
  }

  delete(id: string): { deletedId: string } {
    const exists = this.tokens.some((t) => t.id === id)
    if (!exists) {
      throw new Error(`未找到 Token：${id}`)
    }
    this.tokens = this.tokens.filter((t) => t.id !== id)
    this.persist()
    return { deletedId: id }
  }

  verify(providedToken: string | undefined, primaryToken: string): ClientTokenIdentity | null {
    if (!providedToken) return null

    if (timingSafeCompareStrings(providedToken, primaryToken)) {
      return {
        id: 'primary',
        name: 'primary-token',
        isPrimary: true,
        allowedProjects: '*',
        allowMcp: true,
        allowA2a: true,
      }
    }

    const candidateHash = hashTokenSha256(providedToken)
    for (const item of this.tokens) {
      if (!item.enabled) continue
      if (timingSafeCompareStrings(candidateHash, item.tokenHash)) {
        const nowMs = Date.now()
        item.lastUsedAt = new Date(nowMs).toISOString()
        const lastPersistMs = this.lastPersistByTokenId.get(item.id) ?? 0
        if (nowMs - lastPersistMs >= this.persistThrottleMs) {
          this.lastPersistByTokenId.set(item.id, nowMs)
          this.persist()
        }
        return {
          id: item.id,
          name: item.name,
          isPrimary: false,
          allowedProjects: item.allowedProjects === '*' ? '*' : [...item.allowedProjects],
          allowMcp: item.allowMcp,
          allowA2a: item.allowA2a,
        }
      }
    }

    return null
  }
}

/**
 * 探测本地项目目录，自动推断名称、多语言技术栈与可用文档/代码白名单目录
 */
export function probeProjectDirectory(dirPath: string): ProbeProjectResult {
  const resolved = path.resolve(dirPath.trim())
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`目录不存在或不可访问：${resolved}`)
  }

  const realRoot = fs.realpathSync(resolved)
  const dirBase = path.basename(realRoot)
  const suggestedId =
    dirBase
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'custom-project'

  let suggestedName = dirBase
  const stackTags: string[] = []
  let suggestedDescription = ''

  const pushTag = (tag: string) => {
    if (tag && !stackTags.includes(tag)) {
      stackTags.push(tag)
    }
  }

  // 1. Node.js / 前端生态 (package.json)
  const pkgPath = path.join(realRoot, 'package.json')
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string
        description?: string
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      if (pkg.name && pkg.name.trim()) {
        const cleanPkgName = pkg.name.trim().replace(/^@[^/]+\//, '')
        if (cleanPkgName && !['app', 'web', 'frontend', 'nuxt-app'].includes(cleanPkgName.toLowerCase())) {
          suggestedName = cleanPkgName.length > dirBase.length ? cleanPkgName : dirBase
        }
      }
      if (pkg.description) {
        suggestedDescription = pkg.description
      }
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
      if (deps.nuxt) pushTag('Nuxt')
      else if (deps.next) pushTag('Next.js')
      else if (deps['@nestjs/core']) pushTag('NestJS')
      else if (deps.vue) pushTag('Vue')
      else if (deps.react) pushTag('React')
      else if (deps.express) pushTag('Express')
      else if (deps.fastify) pushTag('Fastify')
      else if (deps.hono) pushTag('Hono')
      else pushTag('Node.js')

      if (deps.vite) pushTag('Vite')
      if (deps.typescript) pushTag('TypeScript')
    } catch {
      // 忽略无法解析的 package.json
    }
  }

  // 2. Go (go.mod)
  const goModPath = path.join(realRoot, 'go.mod')
  if (fs.existsSync(goModPath)) {
    pushTag('Go')
    try {
      const goMod = fs.readFileSync(goModPath, 'utf8')
      if (/gin-gonic\/gin/.test(goMod)) pushTag('Gin')
      else if (/labstack\/echo/.test(goMod)) pushTag('Echo')
      else if (/gofiber\/fiber/.test(goMod)) pushTag('Fiber')
      else if (/go-chi\/chi/.test(goMod)) pushTag('Chi')
      if (/google\.golang\.org\/grpc/.test(goMod)) pushTag('gRPC')
    } catch {
      // 忽略
    }
  }

  // 3. Python (pyproject.toml / requirements.txt)
  const pyprojectPath = path.join(realRoot, 'pyproject.toml')
  const reqTxtPath = path.join(realRoot, 'requirements.txt')
  if (fs.existsSync(pyprojectPath) || fs.existsSync(reqTxtPath)) {
    pushTag('Python')
    try {
      const pyManifest =
        (fs.existsSync(pyprojectPath) ? fs.readFileSync(pyprojectPath, 'utf8') : '') +
        '\n' +
        (fs.existsSync(reqTxtPath) ? fs.readFileSync(reqTxtPath, 'utf8') : '')
      if (/fastapi/i.test(pyManifest)) pushTag('FastAPI')
      else if (/django/i.test(pyManifest)) pushTag('Django')
      else if (/flask/i.test(pyManifest)) pushTag('Flask')
      if (/pydantic/i.test(pyManifest)) pushTag('Pydantic')
    } catch {
      // 忽略
    }
  }

  // 4. Java / Kotlin (pom.xml / build.gradle / build.gradle.kts)
  const pomPath = path.join(realRoot, 'pom.xml')
  const gradlePath = path.join(realRoot, 'build.gradle')
  const gradleKtsPath = path.join(realRoot, 'build.gradle.kts')
  if (fs.existsSync(pomPath) || fs.existsSync(gradlePath) || fs.existsSync(gradleKtsPath)) {
    const manifest = [pomPath, gradlePath, gradleKtsPath]
      .filter((p) => fs.existsSync(p))
      .map((p) => {
        try {
          return fs.readFileSync(p, 'utf8')
        } catch {
          return ''
        }
      })
      .join('\n')
    if (fs.existsSync(gradleKtsPath) || /kotlin/i.test(manifest)) {
      pushTag('Kotlin')
    } else {
      pushTag('Java')
    }
    if (/spring-boot/i.test(manifest)) pushTag('Spring Boot')
  }

  // 5. Rust (Cargo.toml)
  const cargoPath = path.join(realRoot, 'Cargo.toml')
  if (fs.existsSync(cargoPath)) {
    pushTag('Rust')
    try {
      const cargo = fs.readFileSync(cargoPath, 'utf8')
      if (/\baxum\b/.test(cargo)) pushTag('Axum')
      else if (/\bactix-web\b/.test(cargo)) pushTag('Actix')
      if (/\btokio\b/.test(cargo)) pushTag('Tokio')
    } catch {
      // 忽略
    }
  }

  // 6. PHP (composer.json)
  const composerPath = path.join(realRoot, 'composer.json')
  if (fs.existsSync(composerPath)) {
    pushTag('PHP')
    try {
      const composer = fs.readFileSync(composerPath, 'utf8')
      if (/laravel\/framework/i.test(composer)) pushTag('Laravel')
      else if (/symfony\//i.test(composer)) pushTag('Symfony')
    } catch {
      // 忽略
    }
  }

  // 7. 其他常见语言清单
  try {
    const rootEntries = fs.readdirSync(realRoot)
    if (rootEntries.some((f) => f.endsWith('.csproj') || f.endsWith('.sln'))) {
      pushTag('C# / .NET')
    }
    if (rootEntries.includes('Gemfile')) pushTag('Ruby')
    if (rootEntries.includes('pubspec.yaml')) pushTag('Dart / Flutter')
    if (rootEntries.includes('CMakeLists.txt')) pushTag('C/C++')
  } catch {
    // 忽略
  }

  const suggestedStack = stackTags.length > 0 ? stackTags.join(' + ') : 'Multi-language Repository'

  const pruneRedundantParentDirs = (dirs: string[]): string[] =>
    dirs.filter(
      (dir) => !dirs.some((other) => other !== dir && other.startsWith(`${dir}/`)),
    )

  const detectedDocsRoots = pruneRedundantParentDirs(
    CANDIDATE_DOCS_ROOTS.filter((rel) => {
      const abs = path.join(realRoot, rel)
      return fs.existsSync(abs) && fs.statSync(abs).isDirectory()
    }),
  )

  // 细粒度白名单目录优先；如果未命中任何细目录，则回退探测顶层 src/app/lib/core
  let detectedCodeRoots = pruneRedundantParentDirs(
    CANDIDATE_CODE_ROOTS.filter((rel) => {
      const abs = path.join(realRoot, rel)
      return fs.existsSync(abs) && fs.statSync(abs).isDirectory()
    }),
  )
  if (detectedCodeRoots.length === 0) {
    detectedCodeRoots = FALLBACK_TOP_CODE_ROOTS.filter((rel) => {
      const abs = path.join(realRoot, rel)
      return fs.existsSync(abs) && fs.statSync(abs).isDirectory()
    })
  }

  return {
    exists: true,
    root: realRoot,
    suggestedId,
    suggestedName,
    suggestedStack,
    suggestedDescription,
    detectedDocsRoots: detectedDocsRoots.length > 0 ? detectedDocsRoots : ['docs/api'],
    detectedCodeRoots: detectedCodeRoots.length > 0 ? detectedCodeRoots : ['src'],
  }
}

/**
 * 内存环形审计日志（支持筛选与可选本地 JSONL 持久化）
 */
export class AuditLogStore {
  private readonly maxEntries: number
  private readonly logFilePath: string
  private readonly maxFileBytes = 5 * 1024 * 1024
  private entries: AuditLogEntry[] = []
  private seq = 0

  constructor(maxEntries = 200, logFilePath = '') {
    this.maxEntries = maxEntries
    this.logFilePath = logFilePath
    this.loadTailFromFile()
  }

  private loadTailFromFile(): void {
    if (!this.logFilePath || !fs.existsSync(this.logFilePath)) return
    try {
      const lines = fs
        .readFileSync(this.logFilePath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
      const tail = lines.slice(-this.maxEntries)
      const loaded: AuditLogEntry[] = []
      for (const line of tail) {
        try {
          const item = JSON.parse(line) as AuditLogEntry
          if (item && item.id && item.timestamp) {
            loaded.unshift(item)
          }
        } catch {
          // 跳过损坏行
        }
      }
      this.entries = loaded.slice(0, this.maxEntries)
      this.seq = loaded.length
    } catch {
      // 忽略日志文件读失败
    }
  }

  private appendToFile(entry: AuditLogEntry): void {
    if (!this.logFilePath) return
    try {
      const dir = path.dirname(this.logFilePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      if (fs.existsSync(this.logFilePath)) {
        const stat = fs.statSync(this.logFilePath)
        if (stat.size >= this.maxFileBytes) {
          fs.renameSync(this.logFilePath, `${this.logFilePath}.1`)
        }
      }
      fs.appendFileSync(this.logFilePath, JSON.stringify(entry) + '\n', 'utf8')
    } catch {
      // 日志落盘失败不阻断业务请求
    }
  }

  record(
    entry: Omit<AuditLogEntry, 'id' | 'timestamp' | 'clientName' | 'ok' | 'errorMessage'> & {
      clientName?: string
      ok?: boolean
      errorMessage?: string | null
    },
  ): AuditLogEntry {
    this.seq += 1
    const full: AuditLogEntry = {
      id: `log-${this.seq}`,
      timestamp: new Date().toISOString(),
      clientName: entry.clientName ?? 'primary-token',
      ok: entry.ok ?? entry.statusCode < 400,
      errorMessage: entry.errorMessage ?? null,
      ...entry,
    }
    this.entries.unshift(full)
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries
    }
    this.appendToFile(full)
    return full
  }

  listRecent(
    limitOrFilter:
      | number
      | {
          limit?: number
          protocol?: 'MCP' | 'A2A'
          projectId?: string
          onlyErrors?: boolean
        } = 50,
  ): AuditLogEntry[] {
    const opts = typeof limitOrFilter === 'number' ? { limit: limitOrFilter } : limitOrFilter
    const safeLimit = Math.min(Math.max(opts.limit ?? 50, 1), this.maxEntries)
    let list = this.entries
    if (opts.protocol) {
      list = list.filter((item) => item.protocol === opts.protocol)
    }
    if (opts.projectId) {
      list = list.filter((item) => item.projectId === opts.projectId)
    }
    if (opts.onlyErrors) {
      list = list.filter((item) => !item.ok || item.statusCode >= 400)
    }
    return list.slice(0, safeLimit)
  }
}

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SENSITIVE_EXACT_NAMES = new Set([
  '.env',
  '.git',
  'node_modules',
  '.aws',
  '.ssh',
  '.kube',
  'kubeconfig',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
])

const IGNORED_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.nuxt',
  '.next',
  '.output',
  '.vite',
  '.turbo',
  '.cache',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.tox',
  '.gradle',
  '.mvn',
  '.idea',
  '.vscode',
  'obj',
  'Pods',
  '.dart_tool',
  'coverage',
  '.terraform',
])

const SENSITIVE_FILE_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\..+)?$/i,
  /\.(pem|key|p12|pfx|crt|p8|jks|keystore)$/i,
  /^(secrets?|credentials?)(\..+)?$/i,
  /^application-prod.*\.(ya?ml|properties)$/i,
  /^appsettings\.Production\.json$/i,
  /\.tfvars$/i,
  /^kubeconfig(\..+)?$/i,
]

export interface ClientTokenIdentity {
  id: string
  name: string
  isPrimary: boolean
  allowedProjects: string[] | '*'
  allowMcp: boolean
  allowA2a: boolean
}

/**
 * 转义正则表达式特殊字符，防止动态关键字拼装时产生注入或语法异常
 */
export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 常量时间字符串比对
 */
export function timingSafeCompareStrings(aText: string, bText: string): boolean {
  if (!aText || !bText) return false
  const a = Buffer.from(aText, 'utf8')
  const b = Buffer.from(bText, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

/**
 * 计算 Token 的 SHA-256 摘要（持久化只存哈希，不存明文）
 */
export function hashTokenSha256(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * 对密钥进行掩码展示
 */
export function maskToken(token: string): string {
  if (!token || token.length <= 8) return '****'
  return `${token.slice(0, 4)}••••••••${token.slice(-4)}`
}

/**
 * 对输出文本中的高置信度凭据做轻量脱敏兜底（跳过常见模板占位符）
 */
export function redactSensitiveText(text: string): { text: string; redactedCount: number } {
  if (!text) return { text, redactedCount: 0 }
  let redactedCount = 0
  let output = text

  // 1. PEM 私钥块
  output = output.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    () => {
      redactedCount += 1
      return '[REDACTED_PRIVATE_KEY]'
    },
  )

  // 2. 高置信度第三方平台密钥前缀（避免误伤短测试名或类型定义）
  const tokenPatterns: RegExp[] = [
    /\b(sk-[A-Za-z0-9_-]{20,})\b/g,
    /\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g,
    /\b(github_pat_[A-Za-z0-9_]{20,})\b/g,
    /\b(AKIA[0-9A-Z]{16})\b/g,
    /\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
  ]

  for (const pattern of tokenPatterns) {
    output = output.replace(pattern, (match) => {
      redactedCount += 1
      return `${match.slice(0, 4)}***[REDACTED]`
    })
  }

  // 3. 长明文 Bearer Token（排除 <...> / ${...} / process.env 等占位符）
  output = output.replace(/(Authorization["']?\s*[:=]\s*["']?Bearer\s+)([^\s"'`<>]+)/gi, (full, prefix, tok: string) => {
    if (
      tok.length < 20 ||
      tok.includes('<') ||
      tok.includes('${') ||
      tok.includes('process.env') ||
      tok.includes('REDACTED')
    ) {
      return full
    }
    redactedCount += 1
    return `${prefix}${maskToken(tok)}`
  })

  // 4. 数据库与中间件连接串密码脱敏
  output = output.replace(
    /\b((?:postgres|postgresql|mysql|mariadb|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@"'`]+:)([^@\s"'`]+)(@)/gi,
    (full, prefix, pass: string, suffix) => {
      if (pass.includes('<') || pass.includes('${') || pass.includes('REDACTED')) {
        return full
      }
      redactedCount += 1
      return `${prefix}***[REDACTED]${suffix}`
    },
  )

  return { text: output, redactedCount }
}

/**
 * 判断目录名称是否应在自动遍历扫描时跳过（构建产物、第三方依赖、IDE 缓存等）
 */
export function isIgnoredScanDir(segment: string): boolean {
  return IGNORED_SCAN_DIRS.has(segment)
}

/**
 * 判断路径中的任意段是否命中敏感文件或目录规则
 */
export function isSensitiveSegment(segment: string): boolean {
  if (!segment) return false
  if (SENSITIVE_EXACT_NAMES.has(segment)) {
    return true
  }
  return SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(segment))
}

/**
 * 检查相对路径是否包含敏感段
 */
export function hasSensitivePathSegment(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  return normalized.split('/').some((seg) => isSensitiveSegment(seg))
}

/**
 * 校验并规范化白名单目录列表（禁止绝对路径、.. 与敏感目录）
 */
export function validateSubRootList(roots: string[], label: string): string[] {
  const cleaned: string[] = []
  const seen = new Set<string>()

  for (const item of roots) {
    const normalized = item.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!normalized) continue
    if (item.trim().startsWith('/') || /^[a-zA-Z]:/.test(item.trim())) {
      throw new Error(`${label} 中禁止包含绝对路径：${item}`)
    }
    const parts = normalized.split('/').filter((s) => s.length > 0 && s !== '.')
    if (parts.length === 0 || parts.some((s) => s === '..')) {
      throw new Error(`${label} 包含非法路径段：${item}`)
    }
    if (parts.some((s) => isSensitiveSegment(s))) {
      throw new Error(`${label} 禁止包含敏感目录或文件：${item}`)
    }
    const finalPath = parts.join('/')
    if (!seen.has(finalPath)) {
      seen.add(finalPath)
      cleaned.push(finalPath)
    }
  }

  return cleaned
}

/**
 * 校验并解析安全的相对路径，确保目标真实路径落在允许的只读根目录内且不命中敏感文件。
 */
export function assertSafeRelativePath(
  projectRoot: string,
  allowedRoots: string[],
  relPath: string,
): { realPath: string; normalizedRelPath: string } {
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('路径不能为空')
  }

  const trimmed = relPath.trim().replace(/\\/g, '/')
  if (trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error('禁止使用绝对路径')
  }

  const parts = trimmed.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  if (parts.length === 0) {
    throw new Error('路径不能为空或仅包含当前目录符号')
  }
  if (parts.some((seg) => seg === '..')) {
    throw new Error('禁止使用 .. 进行路径穿越')
  }
  if (parts.some((seg) => isSensitiveSegment(seg))) {
    throw new Error('安全策略拦截：禁止访问敏感文件或目录')
  }

  const normalizedRelPath = parts.join('/')
  const realProjectRoot = fs.realpathSync(projectRoot)
  const candidateAbs = path.resolve(realProjectRoot, normalizedRelPath)

  if (candidateAbs !== realProjectRoot && !candidateAbs.startsWith(`${realProjectRoot}${path.sep}`)) {
    throw new Error('路径超出项目根目录范围')
  }

  if (!fs.existsSync(candidateAbs)) {
    throw new Error(`目标路径不存在：${normalizedRelPath}`)
  }

  const realTarget = fs.realpathSync(candidateAbs)
  const realAllowedDirs = allowedRoots
    .map((dir) => path.resolve(realProjectRoot, dir))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => fs.realpathSync(abs))

  const insideAllowed = realAllowedDirs.some(
    (allowedDir) => realTarget === allowedDir || realTarget.startsWith(`${allowedDir}${path.sep}`),
  )

  if (!insideAllowed) {
    throw new Error(`安全策略拦截：路径 ${normalizedRelPath} 不在允许的只读目录白名单内`)
  }

  const relFromProject = path.relative(realProjectRoot, realTarget).replace(/\\/g, '/')
  if (hasSensitivePathSegment(relFromProject)) {
    throw new Error('安全策略拦截：真实路径命中敏感文件或目录')
  }

  return {
    realPath: realTarget,
    normalizedRelPath: relFromProject,
  }
}

/**
 * 从请求头提取 Bearer Token（支持 Authorization: Bearer <token> 或 X-MCP-Token）
 */
export function extractBearerToken(
  authHeader: string | string[] | undefined,
  altHeader: string | string[] | undefined,
): string | undefined {
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader
  if (typeof rawAuth === 'string') {
    const match = rawAuth.match(/^Bearer\s+(.+)$/i)
    if (match?.[1]) {
      return match[1].trim()
    }
  }

  const rawAlt = Array.isArray(altHeader) ? altHeader[0] : altHeader
  if (typeof rawAlt === 'string' && rawAlt.trim().length > 0) {
    return rawAlt.trim()
  }

  return undefined
}

/**
 * 常量时间校验 Bearer Token（支持 Authorization: Bearer <token> 或 X-MCP-Token）
 */
export function verifyBearerToken(
  authHeader: string | string[] | undefined,
  altHeader: string | string[] | undefined,
  expectedToken: string,
): boolean {
  const provided = extractBearerToken(authHeader, altHeader)
  if (!provided || !expectedToken) {
    return false
  }
  return timingSafeCompareStrings(provided, expectedToken)
}

/**
 * 校验级联调用跳数限制（X-MCP-Hop），防止后端 MCP 与前端 MCP 递归死循环
 */
export function checkHopLimit(
  headers: Record<string, string | string[] | undefined>,
  maxHops: number,
): { ok: true; currentHop: number } | { ok: false; error: string } {
  const rawHop = headers['x-mcp-hop']
  const hopValue = Array.isArray(rawHop) ? rawHop[0] : rawHop

  if (hopValue === undefined || hopValue === '') {
    return { ok: true, currentHop: 0 }
  }

  if (!/^\d+$/.test(hopValue.trim())) {
    return { ok: false, error: `非法请求头 X-MCP-Hop：${hopValue}` }
  }

  const currentHop = Number.parseInt(hopValue.trim(), 10)
  if (!Number.isSafeInteger(currentHop) || currentHop >= maxHops) {
    return {
      ok: false,
      error: `级联跳数超限（X-MCP-Hop=${currentHop}，上限=${maxHops}），已拦截以防止循环调用`,
    }
  }

  return { ok: true, currentHop }
}

/**
 * 判断请求是否来自本机回环地址（用于保护 Web 管理面板与管理 API）
 */
export function isLocalhostRequest(
  remoteAddress: string | undefined,
  forwardedForHeader?: string | string[],
): boolean {
  if (forwardedForHeader !== undefined) {
    const raw = Array.isArray(forwardedForHeader) ? forwardedForHeader[0] : forwardedForHeader
    if (raw && raw.trim().length > 0) {
      return false
    }
  }
  if (!remoteAddress) {
    return false
  }
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  )
}

/**
 * 校验 Host 头是否指向本机回环地址（防 DNS Rebinding 攻击）
 */
export function isLocalHostHeader(hostHeader: string | string[] | undefined): boolean {
  const raw = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader
  if (!raw || typeof raw !== 'string') return false
  const normalized = raw.trim().toLowerCase()
  return (
    normalized === 'localhost' ||
    normalized.startsWith('localhost:') ||
    normalized === '127.0.0.1' ||
    normalized.startsWith('127.0.0.1:') ||
    normalized === '[::1]' ||
    normalized.startsWith('[::1]:')
  )
}

/**
 * 校验管理写操作或敏感读取的 Origin / Referer 是否同源（防 CSRF）
 */
export function isSameOriginAdminRequest(
  hostHeader: string | string[] | undefined,
  originHeader: string | string[] | undefined,
  refererHeader: string | string[] | undefined,
): boolean {
  const rawHost = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.trim().toLowerCase()
  const rawOrigin = (Array.isArray(originHeader) ? originHeader[0] : originHeader)?.trim()
  const rawReferer = (Array.isArray(refererHeader) ? refererHeader[0] : refererHeader)?.trim()

  // 非浏览器直调（无 Origin 与 Referer，如本地 curl / Node 测试）直接放行
  if (!rawOrigin && !rawReferer) {
    return true
  }
  if (!rawHost) {
    return false
  }

  const checkUrlMatchesHost = (candidate: string): boolean => {
    try {
      const parsed = new URL(candidate)
      return parsed.host.toLowerCase() === rawHost
    } catch {
      return false
    }
  }

  if (rawOrigin) {
    if (rawOrigin === 'null') return false
    return checkUrlMatchesHost(rawOrigin)
  }

  if (rawReferer) {
    return checkUrlMatchesHost(rawReferer)
  }

  return false
}

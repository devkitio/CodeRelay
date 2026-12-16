import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  detectLanguageByPath,
  extractEnclosingBlockAst,
  extractEndpointsFromFileAst,
  extractFileSymbols,
  extractReferencedTypeNamesAst,
  type AstSymbolKind,
} from './ast-engine.js'
import type { ProjectConfig } from './config.js'
import {
  extractDocOutline,
  NORMAL_READ_MAX_BYTES,
  readApiDoc,
  scanProjectCodeFiles,
  scanProjectGroupedDocs,
  searchApiDocs,
  searchCode,
} from './scanner.js'
import { assertSafeRelativePath, redactSensitiveText } from './security.js'

const execFileAsync = promisify(execFile)

const TYPE_DEFINITION_KINDS = new Set<AstSymbolKind>([
  'interface',
  'type',
  'enum',
  'struct',
  'class',
  'trait',
])

/**
 * 一站式接口契约聚合检索（AST 驱动全语言）：
 * 一次返回最新接口文档章节 + API 请求/路由处理代码块 + 跨语言关联模型/类型定义
 */
export async function inspectEndpoint(
  projects: ProjectConfig[],
  opts: {
    endpoint: string
    projectId?: string
    maxCodeBlocks?: number
  },
) {
  const needle = opts.endpoint.trim()
  if (!needle) {
    throw new Error('endpoint 参数不能为空')
  }

  const targetProjects = opts.projectId
    ? projects.filter((p) => p.id === opts.projectId)
    : projects

  if (opts.projectId && targetProjects.length === 0) {
    throw new Error(`未找到项目：${opts.projectId}`)
  }

  const maxCodeBlocks = Math.min(Math.max(opts.maxCodeBlocks ?? 4, 1), 8)
  const [docSearch, codeSearch] = await Promise.all([
    searchApiDocs(targetProjects, {
      projectId: opts.projectId,
      query: needle,
      onlyLatest: true,
      maxMatches: 12,
      contextLines: 2,
    }),
    searchCode(targetProjects, {
      projectId: opts.projectId,
      query: needle,
      scope: 'all',
      maxMatches: 15,
    }),
  ])

  const projMap = new Map(targetProjects.map((p) => [p.id, p]))

  // 1. 提取文档对应章节内容（按项目+文件去重，最多 3 个文档）
  const docSections: Array<{
    projectId: string
    path: string
    versionText: string | null
    sectionTitle: string | null
    startLine: number
    endLine: number
    content: string
  }> = []
  const seenDocFiles = new Set<string>()

  for (const hit of docSearch.matches) {
    const fileKey = `${hit.projectId}::${hit.path}`
    if (seenDocFiles.has(fileKey)) continue
    seenDocFiles.add(fileKey)
    if (docSections.length >= 3) break

    const proj = projMap.get(hit.projectId)
    if (!proj) continue
    try {
      const absPath = path.join(proj.root, hit.path)
      const ext = path.posix.extname(hit.path).toLowerCase()
      const outline = await extractDocOutline(absPath, ext)
      const matchedSection = outline.sections.find(
        (s) => hit.line >= s.startLine && hit.line <= s.endLine,
      )
      const readStart = matchedSection ? matchedSection.startLine : Math.max(1, hit.line - 15)
      const readLen = matchedSection
        ? Math.min(120, matchedSection.endLine - matchedSection.startLine + 1)
        : 60
      const docRead = await readApiDoc(proj, hit.path, {
        startLine: readStart,
        maxLines: readLen,
      })
      if ('content' in docRead) {
        docSections.push({
          projectId: proj.id,
          path: hit.path,
          versionText: docRead.versionText,
          sectionTitle: matchedSection?.title ?? null,
          startLine: docRead.startLine,
          endLine: docRead.endLine,
          content: docRead.content,
        })
      }
    } catch {
      // 忽略单份文档切片失败，保留搜索命中
    }
  }

  // 2. 基于 AST 提取包裹命中的完整代码块并收集跨语言引用类型
  const codeHits: Array<{ projectId: string; path: string; line: number; priority: number }> = []
  const seenHitKeys = new Set<string>()
  const pushHit = (hit: { projectId: string; path: string; line: number; priority: number }) => {
    const key = `${hit.projectId}::${hit.path}::${hit.line}`
    if (seenHitKeys.has(key)) return
    seenHitKeys.add(key)
    codeHits.push(hit)
  }

  // 当查询像 URL 路径或纯文本命中不足时，同步结合 AST 端点提取器（覆盖带前缀分组路由，如 FastAPI APIRouter / Gin Group / Spring @RequestMapping）
  if (needle.includes('/') || codeSearch.matches.length < maxCodeBlocks) {
    const astEpRes = await listAndCheckEndpoints(targetProjects, {
      projectId: opts.projectId,
      keyword: needle,
      checkDrift: false,
      limit: 15,
    })
    for (const ep of astEpRes.endpoints) {
      pushHit({
        projectId: ep.projectId,
        path: ep.sourcePath,
        line: ep.line,
        priority: ep.role === 'ref' ? 2 : 0,
      })
    }
  }

  for (const m of codeSearch.matches) {
    pushHit({
      projectId: m.projectId,
      path: m.path,
      line: m.line,
      priority: 1,
    })
  }

  codeHits.sort((a, b) => a.priority - b.priority)

  const codeBlocks: Array<{
    projectId: string
    path: string
    language: string
    hitLine: number
    startLine: number
    endLine: number
    symbolName: string | null
    symbolKind: AstSymbolKind | null
    parserEngine: 'tree-sitter' | 'fallback'
    code: string
    referencedTypes: string[]
  }> = []
  const seenBlocks = new Set<string>()
  const typeCandidatesByProject = new Map<string, Set<string>>()

  for (const hit of codeHits) {
    if (codeBlocks.length >= maxCodeBlocks) break
    const proj = projMap.get(hit.projectId)
    if (!proj) continue
    const absPath = path.join(proj.root, hit.path)
    try {
      const stat = await fsp.stat(absPath)
      if (stat.size > NORMAL_READ_MAX_BYTES) continue
      const raw = await fsp.readFile(absPath, 'utf8')
      if (raw.includes('\u0000')) continue

      const block = await extractEnclosingBlockAst(hit.path, raw, hit.line)
      const blockKey = `${proj.id}::${hit.path}::${block.startLine}-${block.endLine}`
      if (seenBlocks.has(blockKey)) continue
      seenBlocks.add(blockKey)

      const refTypes = await extractReferencedTypeNamesAst(
        hit.path,
        raw,
        block.startLine,
        block.endLine,
      )
      if (refTypes.length > 0) {
        const set = typeCandidatesByProject.get(proj.id) ?? new Set<string>()
        for (const t of refTypes) set.add(t)
        typeCandidatesByProject.set(proj.id, set)
      }

      codeBlocks.push({
        projectId: proj.id,
        path: hit.path,
        language: detectLanguageByPath(hit.path),
        hitLine: hit.line,
        startLine: block.startLine,
        endLine: block.endLine,
        symbolName: block.symbolName,
        symbolKind: block.symbolKind,
        parserEngine: block.parserEngine,
        code: block.code,
        referencedTypes: refTypes,
      })
    } catch {
      // 忽略单文件提取失败
    }
  }

  // 3. 在项目全部白名单源码中跨语言定位模型/类型定义（先文本预筛选再跑 AST）
  const typeDefinitions: Array<{
    projectId: string
    typeName: string
    kind: AstSymbolKind
    language: string
    path: string
    startLine: number
    endLine: number
    code: string
  }> = []
  const seenTypes = new Set<string>()

  for (const [projId, typeNames] of typeCandidatesByProject.entries()) {
    const proj = projMap.get(projId)
    if (!proj || typeNames.size === 0) continue
    const codeFiles = await scanProjectCodeFiles(proj, 'all')

    // 优先扫描类型/模型目录，再扫描其余目录
    const prioritized = [...codeFiles]
      .filter((f) => f.sizeBytes <= NORMAL_READ_MAX_BYTES)
      .sort((a, b) => {
        const score = (p: string) =>
          /(type|model|schema|dto|vo|entity|domain|proto|struct)/i.test(p) ? 0 : 1
        return score(a.relativePath) - score(b.relativePath)
      })

    const targetList = Array.from(typeNames)
    for (const file of prioritized) {
      if (typeDefinitions.length >= 10) break
      let raw: string
      try {
        raw = await fsp.readFile(file.absPath, 'utf8')
      } catch {
        continue
      }
      if (raw.includes('\u0000')) continue

      const candidateNames = targetList.filter(
        (name) => !seenTypes.has(`${projId}::${name}`) && raw.includes(name),
      )
      if (candidateNames.length === 0) continue

      const astCacheKey = `${file.absPath}:${file.mtimeMs}:${file.sizeBytes}`
      const outline = await extractFileSymbols(file.relativePath, raw, astCacheKey)
      const lines = raw.split(/\r?\n/)

      for (const typeName of candidateNames) {
        if (typeDefinitions.length >= 10) break
        const dedupeKey = `${projId}::${typeName}`
        if (seenTypes.has(dedupeKey)) continue

        const sym = outline.symbols.find(
          (s) => s.name === typeName && TYPE_DEFINITION_KINDS.has(s.kind),
        )
        if (!sym) continue

        seenTypes.add(dedupeKey)
        const endLine = Math.min(sym.endLine, sym.startLine + 119)
        const redacted = redactSensitiveText(lines.slice(sym.startLine - 1, endLine).join('\n'))
        typeDefinitions.push({
          projectId: projId,
          typeName: sym.name,
          kind: sym.kind,
          language: outline.language,
          path: file.relativePath,
          startLine: sym.startLine,
          endLine,
          code: redacted.text,
        })
      }
    }
  }

  return {
    endpoint: needle,
    matchedProjects: Array.from(
      new Set([...docSections.map((d) => d.projectId), ...codeBlocks.map((c) => c.projectId)]),
    ),
    docSections,
    docSearchMatches: docSearch.matches.slice(0, 8),
    codeBlocks,
    typeDefinitions,
  }
}

/**
 * 获取指定白名单代码文件的 AST 符号大纲（支持全语言）
 */
export async function getCodeFileOutline(project: ProjectConfig, relPath: string) {
  const { realPath, normalizedRelPath } = assertSafeRelativePath(
    project.root,
    project.codeRoots,
    relPath,
  )

  const stat = await fsp.stat(realPath)
  if (!stat.isFile()) {
    throw new Error(`目标路径不是普通文件：${normalizedRelPath}`)
  }
  if (stat.size > NORMAL_READ_MAX_BYTES) {
    throw new Error(
      `文件体积超过大纲解析上限（${stat.size} bytes > ${NORMAL_READ_MAX_BYTES} bytes），请改用 read_code 分页读取`,
    )
  }

  const raw = await fsp.readFile(realPath, 'utf8')
  if (raw.includes('\u0000')) {
    throw new Error('检测到二进制内容，拒绝解析大纲')
  }

  const outline = await extractFileSymbols(normalizedRelPath, raw)
  return {
    projectId: project.id,
    path: normalizedRelPath,
    language: outline.language,
    parserEngine: outline.parserEngine,
    totalLines: outline.totalLines,
    symbolCount: outline.symbols.length,
    symbols: outline.symbols,
  }
}

/**
 * 跨语言 AST 符号定义查找（先文本预筛选，再按 AST 符号精确匹配）
 */
export async function findCodeSymbols(
  projects: ProjectConfig[],
  opts: {
    symbol: string
    projectId?: string
    kind?: AstSymbolKind
    language?: string
    exact?: boolean
    includeCode?: boolean
    limit?: number
  },
) {
  const needle = opts.symbol.trim()
  if (!needle) {
    throw new Error('symbol 参数不能为空')
  }

  const targetProjects = opts.projectId
    ? projects.filter((p) => p.id === opts.projectId)
    : projects

  if (opts.projectId && targetProjects.length === 0) {
    throw new Error(`未找到项目：${opts.projectId}`)
  }

  const exact = opts.exact ?? false
  const includeCode = opts.includeCode ?? true
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100)
  const needleLower = needle.toLowerCase()

  const matches: Array<{
    projectId: string
    path: string
    language: string
    parserEngine: 'tree-sitter' | 'fallback'
    name: string
    kind: AstSymbolKind
    containerName?: string
    exported?: boolean
    startLine: number
    endLine: number
    signature: string
    code?: string
  }> = []

  for (const proj of targetProjects) {
    if (matches.length >= limit) break
    const codeFiles = await scanProjectCodeFiles(proj, 'all', opts.language)

    for (const file of codeFiles) {
      if (matches.length >= limit) break
      if (file.sizeBytes > NORMAL_READ_MAX_BYTES) continue

      let raw: string
      try {
        raw = await fsp.readFile(file.absPath, 'utf8')
      } catch {
        continue
      }
      if (raw.includes('\u0000')) continue
      if (!raw.toLowerCase().includes(needleLower)) continue

      const astCacheKey = `${file.absPath}:${file.mtimeMs}:${file.sizeBytes}`
      const outline = await extractFileSymbols(file.relativePath, raw, astCacheKey)
      const lines = includeCode ? raw.split(/\r?\n/) : []

      for (const sym of outline.symbols) {
        if (matches.length >= limit) break
        if (opts.kind && sym.kind !== opts.kind) continue
        const symLower = sym.name.toLowerCase()
        const isHit = exact ? symLower === needleLower : symLower.includes(needleLower)
        if (!isHit) continue

        let codeText: string | undefined
        if (includeCode) {
          const sliceEnd = Math.min(sym.endLine, sym.startLine + 79)
          codeText = redactSensitiveText(lines.slice(sym.startLine - 1, sliceEnd).join('\n')).text
        }

        matches.push({
          projectId: proj.id,
          path: file.relativePath,
          language: outline.language,
          parserEngine: outline.parserEngine,
          name: sym.name,
          kind: sym.kind,
          ...(sym.containerName ? { containerName: sym.containerName } : {}),
          ...(sym.exported ? { exported: true } : {}),
          startLine: sym.startLine,
          endLine: sym.endLine,
          signature: sym.signature,
          ...(codeText !== undefined ? { code: codeText } : {}),
        })
      }
    }
  }

  return {
    symbol: needle,
    exact,
    ...(opts.kind ? { kind: opts.kind } : {}),
    ...(opts.language ? { language: opts.language } : {}),
    totalMatched: matches.length,
    truncated: matches.length >= limit,
    matches,
  }
}

/**
 * 仅在白名单目录范围内执行只读 Git 变更查询
 */
export async function getRecentChanges(
  projects: ProjectConfig[],
  opts: {
    projectId?: string
    limit?: number
    since?: string
    includeDiff?: boolean
    includeWorkingTree?: boolean
  },
) {
  const targetProjects = opts.projectId
    ? projects.filter((p) => p.id === opts.projectId)
    : projects

  if (opts.projectId && targetProjects.length === 0) {
    throw new Error(`未找到项目：${opts.projectId}`)
  }

  const maxCommits = Math.min(Math.max(opts.limit ?? 10, 1), 30)
  const includeDiff = opts.includeDiff ?? false
  const includeWorkingTree = opts.includeWorkingTree ?? true

  const results = await Promise.all(
    targetProjects.map(async (proj) => {
      const watchPaths = Array.from(new Set([...proj.docsRoots, ...proj.codeRoots])).filter((rel) =>
        fs.existsSync(path.resolve(proj.root, rel)),
      )

      if (watchPaths.length === 0) {
        return {
          projectId: proj.id,
          isGitRepo: false,
          commits: [],
          workingTreeChanges: [],
          diffSummary: null,
        }
      }

      try {
        await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
          cwd: proj.root,
          timeout: 3000,
        })
      } catch {
        return {
          projectId: proj.id,
          isGitRepo: false,
          commits: [],
          workingTreeChanges: [],
          diffSummary: null,
        }
      }

      const logArgs = [
        'log',
        '-n',
        String(maxCommits),
        '--name-status',
        '--date=iso-strict',
        '--pretty=format:__COMMIT__%H|%h|%ad|%an|%s',
      ]
      if (opts.since && opts.since.trim()) {
        logArgs.push(`--since=${opts.since.trim()}`)
      }
      logArgs.push('--', ...watchPaths)

      const commits: Array<{
        hash: string
        shortHash: string
        date: string
        author: string
        subject: string
        files: Array<{ status: string; path: string }>
      }> = []

      try {
        const logRes = await execFileAsync('git', logArgs, {
          cwd: proj.root,
          timeout: 5000,
          maxBuffer: 1024 * 1024,
        })
        let current: (typeof commits)[number] | null = null
        for (const rawLine of logRes.stdout.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line) continue
          if (line.startsWith('__COMMIT__')) {
            const [hash, shortHash, date, author, ...subjectParts] = line
              .slice('__COMMIT__'.length)
              .split('|')
            current = {
              hash,
              shortHash,
              date,
              author,
              subject: redactSensitiveText(subjectParts.join('|')).text,
              files: [],
            }
            commits.push(current)
          } else if (current) {
            const parts = line.split(/\t+/)
            if (parts.length >= 2) {
              current.files.push({
                status: parts[0],
                path: parts.slice(1).join(' -> '),
              })
            }
          }
        }
      } catch {
        // 空仓库无提交时忽略
      }

      const workingTreeChanges: Array<{ status: string; path: string }> = []
      if (includeWorkingTree) {
        try {
          const statusRes = await execFileAsync(
            'git',
            ['status', '--porcelain', '--', ...watchPaths],
            { cwd: proj.root, timeout: 3000 },
          )
          for (const line of statusRes.stdout.split(/\r?\n/)) {
            if (!line.trim()) continue
            const status = line.slice(0, 2).trim()
            const filePath = line.slice(3).trim()
            if (filePath) {
              workingTreeChanges.push({ status, path: filePath })
            }
          }
        } catch {
          // 忽略状态读取错误
        }
      }

      let diffSummary: string | null = null
      if (includeDiff) {
        try {
          const diffArgs =
            commits.length > 0
              ? ['diff', '--unified=2', `${commits[Math.min(commits.length - 1, 2)].hash}~1..HEAD`, '--', ...watchPaths]
              : ['diff', '--unified=2', '--', ...watchPaths]
          const diffRes = await execFileAsync('git', diffArgs, {
            cwd: proj.root,
            timeout: 5000,
            maxBuffer: 1024 * 1024,
          })
          const diffLines = diffRes.stdout.split(/\r?\n/)
          const truncatedLines = diffLines.slice(0, 250)
          diffSummary = redactSensitiveText(truncatedLines.join('\n')).text
          if (diffLines.length > 250) {
            diffSummary += `\n... (共 ${diffLines.length} 行，已截断至前 250 行)`
          }
        } catch {
          try {
            const wtDiff = await execFileAsync(
              'git',
              ['diff', '--unified=2', '--', ...watchPaths],
              { cwd: proj.root, timeout: 5000, maxBuffer: 1024 * 1024 },
            )
            if (wtDiff.stdout.trim()) {
              diffSummary = redactSensitiveText(
                wtDiff.stdout.split(/\r?\n/).slice(0, 250).join('\n'),
              ).text
            }
          } catch {
            diffSummary = null
          }
        }
      }

      return {
        projectId: proj.id,
        isGitRepo: true,
        watchedRoots: watchPaths,
        commits,
        workingTreeChanges,
        diffSummary,
      }
    }),
  )

  return { projects: results }
}

function normalizeEndpointPath(raw: string): string {
  const noQuery = raw.split('?')[0].trim()
  // 将各语言路径参数风格（${id}、:id、<int:id>、<id>、{id}）统一归一化为 {param}
  const normalizedParams = noQuery
    .replace(/\$\{[^}]+\}/g, '{param}')
    .replace(/<(?:[A-Za-z_]+:)?[A-Za-z0-9_]+>/g, '{param}')
    .replace(/\{[A-Za-z0-9_]+\}/g, '{param}')
    .replace(/\/:[A-Za-z0-9_]+/g, '/{param}')
  return normalizedParams.length > 1 ? normalizedParams.replace(/\/+$/, '') : normalizedParams
}

/**
 * 基于 AST 与多语言框架规则提取 API/RPC 端点清单，并可选与最新文档对比做契约漂移检测
 */
export async function listAndCheckEndpoints(
  projects: ProjectConfig[],
  opts: {
    projectId?: string
    keyword?: string
    checkDrift?: boolean
    limit?: number
  },
) {
  const targetProjects = opts.projectId
    ? projects.filter((p) => p.id === opts.projectId)
    : projects

  if (opts.projectId && targetProjects.length === 0) {
    throw new Error(`未找到项目：${opts.projectId}`)
  }

  const checkDrift = opts.checkDrift ?? false
  const limit = Math.min(Math.max(opts.limit ?? 150, 1), 400)
  const keywordLower = opts.keyword?.trim().toLowerCase()

  const codeEndpoints: Array<{
    projectId: string
    endpoint: string
    normalizedEndpoint: string
    method: string
    role: 'server' | 'client' | 'rpc' | 'ref'
    framework?: string
    language: string
    sourcePath: string
    line: number
  }> = []

  const docEndpointsSet = new Map<string, Set<string>>()
  const docEndpointSamples = new Map<
    string,
    { projectId: string; endpoint: string; path: string; line: number }
  >()

  await Promise.all(
    targetProjects.map(async (proj) => {
      const codeFiles = await scanProjectCodeFiles(proj, 'all')
      for (const file of codeFiles) {
        if (file.sizeBytes > NORMAL_READ_MAX_BYTES) continue
        let raw: string
        try {
          raw = await fsp.readFile(file.absPath, 'utf8')
        } catch {
          continue
        }
        if (raw.includes('\u0000')) continue

        const extracted = await extractEndpointsFromFileAst(
          file.relativePath,
          raw,
          file.relativePath,
          `${file.absPath}:${file.mtimeMs}:${file.sizeBytes}`,
        )
        for (const item of extracted) {
          const norm = normalizeEndpointPath(item.endpoint)
          if (keywordLower && !norm.toLowerCase().includes(keywordLower)) continue
          codeEndpoints.push({
            projectId: proj.id,
            endpoint: item.endpoint,
            normalizedEndpoint: norm,
            method: item.method,
            role: item.role,
            ...(item.framework ? { framework: item.framework } : {}),
            language: file.language,
            sourcePath: file.relativePath,
            line: item.line,
          })
        }
      }

      if (checkDrift) {
        const docs = await scanProjectGroupedDocs(proj)
        const docSet = new Set<string>()
        for (const doc of docs) {
          if (!doc.isLatest || doc.sizeBytes > NORMAL_READ_MAX_BYTES) continue
          try {
            const raw = await fsp.readFile(path.join(proj.root, doc.relativePath), 'utf8')
            const lines = raw.split(/\r?\n/)
            for (let i = 0; i < lines.length; i++) {
              const docUrlRegex =
                /(?:^|[\s`"'(:])(\/(?:api|v\d+|oauth|auth|pay|order|user|admin)[A-Za-z0-9_\-./{}$:<>]*)/g
              let dm: RegExpExecArray | null
              while ((dm = docUrlRegex.exec(lines[i])) !== null) {
                const rawEp = dm[1].replace(/[),.;]+$/, '')
                if (rawEp.startsWith('//')) continue
                const norm = normalizeEndpointPath(rawEp)
                if (keywordLower && !norm.toLowerCase().includes(keywordLower)) continue
                docSet.add(norm)
                const key = `${proj.id}::${norm}`
                if (!docEndpointSamples.has(key)) {
                  docEndpointSamples.set(key, {
                    projectId: proj.id,
                    endpoint: norm,
                    path: doc.relativePath,
                    line: i + 1,
                  })
                }
              }
            }
          } catch {
            // 忽略读失败文档
          }
        }
        docEndpointsSet.set(proj.id, docSet)
      }
    }),
  )

  const dedupedCode: typeof codeEndpoints = []
  const seenCode = new Set<string>()
  for (const item of codeEndpoints) {
    const key = `${item.projectId}::${item.method}::${item.normalizedEndpoint}::${item.sourcePath}`
    if (seenCode.has(key)) continue
    seenCode.add(key)
    dedupedCode.push(item)
  }

  dedupedCode.sort((a, b) =>
    a.projectId === b.projectId
      ? a.normalizedEndpoint.localeCompare(b.normalizedEndpoint)
      : a.projectId.localeCompare(b.projectId),
  )

  let driftReport:
    | {
        matchedCount: number
        onlyInCode: Array<{ projectId: string; endpoint: string; sourcePath: string; line: number }>
        onlyInDocs: Array<{ projectId: string; endpoint: string; path: string; line: number }>
      }
    | undefined

  if (checkDrift) {
    const codeByProject = new Map<string, Set<string>>()
    for (const c of dedupedCode) {
      const set = codeByProject.get(c.projectId) ?? new Set<string>()
      set.add(c.normalizedEndpoint)
      codeByProject.set(c.projectId, set)
    }

    const onlyInCode: Array<{ projectId: string; endpoint: string; sourcePath: string; line: number }> = []
    const onlyInDocs: Array<{ projectId: string; endpoint: string; path: string; line: number }> = []
    let matchedCount = 0

    for (const proj of targetProjects) {
      const cSet = codeByProject.get(proj.id) ?? new Set<string>()
      const dSet = docEndpointsSet.get(proj.id) ?? new Set<string>()

      for (const ep of cSet) {
        if (dSet.has(ep)) {
          matchedCount += 1
        } else {
          const sample = dedupedCode.find(
            (c) => c.projectId === proj.id && c.normalizedEndpoint === ep,
          )
          if (sample) {
            onlyInCode.push({
              projectId: proj.id,
              endpoint: ep,
              sourcePath: sample.sourcePath,
              line: sample.line,
            })
          }
        }
      }

      for (const ep of dSet) {
        if (!cSet.has(ep)) {
          const sample = docEndpointSamples.get(`${proj.id}::${ep}`)
          if (sample) {
            onlyInDocs.push(sample)
          }
        }
      }
    }

    driftReport = {
      matchedCount,
      onlyInCode: onlyInCode.slice(0, 80),
      onlyInDocs: onlyInDocs.slice(0, 80),
    }
  }

  return {
    totalEndpoints: dedupedCode.length,
    truncated: dedupedCode.length > limit,
    endpoints: dedupedCode.slice(0, limit),
    ...(driftReport ? { drift: driftReport } : {}),
  }
}

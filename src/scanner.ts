import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import { promisify } from 'node:util'
import { clearAstCache, detectLanguageByPath } from './ast-engine.js'
import type { ProjectConfig, ProjectRuntimeEntry } from './config.js'
import {
  assertSafeRelativePath,
  escapeRegExp,
  hasSensitivePathSegment,
  isIgnoredScanDir,
  isSensitiveSegment,
  redactSensitiveText,
} from './security.js'
import {
  groupAndRankDocs,
  isSupportedDocFile,
  parseDocIdentity,
  type GroupedDocEntry,
  type ParsedDocIdentity,
} from './versioning.js'

const execFileAsync = promisify(execFile)

export const NORMAL_READ_MAX_BYTES = 512 * 1024 // 常规一次性读取上限 512KB
export const STREAM_READ_MAX_BYTES = 10 * 1024 * 1024 // 超大文本文件流式分页/搜索上限 10MB
const MAX_LINES_PER_READ = 500
const DEFAULT_CACHE_TTL_MS = 4000

const BINARY_FILE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.icns',
  '.svg',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.webm',
  '.mov',
  '.avi',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.7z',
  '.rar',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.wasm',
  '.so',
  '.dll',
  '.dylib',
  '.exe',
  '.bin',
  '.o',
  '.a',
  '.class',
  '.pyc',
  '.pyo',
  '.jar',
  '.war',
  '.ear',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.db',
  '.sqlite',
  '.sqlite3',
  '.lock',
])

const IGNORED_LOCK_FILENAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'cargo.lock',
  'go.sum',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
  'podfile.lock',
  'pubspec.lock',
])

export function isSupportedCodeFile(relPath: string): boolean {
  const baseName = path.posix.basename(relPath).toLowerCase()
  if (IGNORED_LOCK_FILENAMES.has(baseName)) return false
  const ext = path.posix.extname(baseName)
  if (BINARY_FILE_EXTS.has(ext)) return false
  return true
}

export type CodeSearchScope = 'all' | 'api' | 'types' | 'tests' | 'core'
export type SearchMatchMode = 'substring' | 'all_terms' | 'any_term' | 'regex'

export interface WalkedFile {
  relativePath: string
  absPath: string
  sizeBytes: number
  mtimeMs: number
  language: string
}

export interface DocSectionItem {
  level: number
  title: string
  startLine: number
  endLine: number
  kind: 'heading' | 'openapi_path'
}

interface ProjectScanCacheEntry {
  expiresAt: number
  docs?: GroupedDocEntry[]
  codeFiles?: WalkedFile[]
  git?: { branch: string | null; lastCommit: string | null }
}

const projectScanCache = new Map<string, ProjectScanCacheEntry>()
let configuredCacheTtlMs = DEFAULT_CACHE_TTL_MS

export function setScanCacheTtlMs(ttlMs: number): void {
  configuredCacheTtlMs = Math.max(0, Math.min(60000, ttlMs))
}

export function clearScanCache(projectId?: string): void {
  if (!projectId) {
    projectScanCache.clear()
    clearAstCache()
    return
  }
  for (const key of projectScanCache.keys()) {
    if (key === projectId || key.startsWith(`${projectId}::`)) {
      projectScanCache.delete(key)
    }
  }
}

/**
 * 异步遍历指定根目录（跳过隐藏敏感目录、node_modules 及越界符号链接）
 */
async function walkDirectoryFilesAsync(
  projectRoot: string,
  rootSubDir: string,
  fileFilter: (relPath: string) => boolean,
): Promise<WalkedFile[]> {
  let realProjectRoot: string
  try {
    realProjectRoot = await fsp.realpath(projectRoot)
  } catch {
    return []
  }

  const startAbs = path.resolve(realProjectRoot, rootSubDir)
  let startStat: fs.Stats
  try {
    startStat = await fsp.stat(startAbs)
  } catch {
    return []
  }
  if (!startStat.isDirectory()) return []

  const realStartAbs = await fsp.realpath(startAbs)
  const visitedDirs = new Set<string>([realStartAbs])
  const results: WalkedFile[] = []

  const stack: string[] = [realStartAbs]
  while (stack.length > 0) {
    const currentDir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true })
    } catch {
      continue
    }

    const checks = await Promise.all(
      entries.map(async (entry) => {
        if (isSensitiveSegment(entry.name) || isIgnoredScanDir(entry.name)) return null
        const entryAbs = path.join(currentDir, entry.name)
        try {
          const realEntry = await fsp.realpath(entryAbs)
          if (
            realEntry !== realProjectRoot &&
            !realEntry.startsWith(`${realProjectRoot}${path.sep}`)
          ) {
            return null
          }
          const relFromProject = path.relative(realProjectRoot, realEntry).replace(/\\/g, '/')
          if (hasSensitivePathSegment(relFromProject)) return null
          const stat = await fsp.stat(realEntry)
          return { realEntry, relFromProject, stat }
        } catch {
          return null
        }
      }),
    )

    for (const item of checks) {
      if (!item) continue
      if (item.stat.isDirectory()) {
        if (!visitedDirs.has(item.realEntry)) {
          visitedDirs.add(item.realEntry)
          stack.push(item.realEntry)
        }
      } else if (item.stat.isFile() && fileFilter(item.relFromProject)) {
        results.push({
          relativePath: item.relFromProject,
          absPath: item.realEntry,
          sizeBytes: item.stat.size,
          mtimeMs: item.stat.mtimeMs,
          language: detectLanguageByPath(item.relFromProject),
        })
      }
    }
  }

  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

function getOrCreateCacheBucket(cacheKey: string): ProjectScanCacheEntry {
  const now = Date.now()
  const existing = projectScanCache.get(cacheKey)
  if (existing && existing.expiresAt > now) {
    return existing
  }
  const fresh: ProjectScanCacheEntry = {
    expiresAt: now + configuredCacheTtlMs,
  }
  if (configuredCacheTtlMs > 0) {
    projectScanCache.set(cacheKey, fresh)
  }
  return fresh
}

/**
 * 扫描单个项目 docsRoots 下的所有受支持文档并完成版本分组排序（带短 TTL 缓存）
 */
export async function scanProjectGroupedDocs(project: ProjectConfig): Promise<GroupedDocEntry[]> {
  const cacheKey = `${project.id}::${project.root}::${project.docsRoots.join(',')}`
  const bucket = getOrCreateCacheBucket(cacheKey)
  if (bucket.docs) {
    return bucket.docs
  }

  const perRootFiles = await Promise.all(
    project.docsRoots.map((docsRoot) =>
      walkDirectoryFilesAsync(project.root, docsRoot, isSupportedDocFile),
    ),
  )

  const parsed: ParsedDocIdentity[] = []
  const seenPaths = new Set<string>()
  for (const files of perRootFiles) {
    for (const file of files) {
      if (seenPaths.has(file.relativePath)) continue
      seenPaths.add(file.relativePath)
      parsed.push(
        parseDocIdentity({
          projectId: project.id,
          relativePath: file.relativePath,
          mtimeMs: file.mtimeMs,
          sizeBytes: file.sizeBytes,
        }),
      )
    }
  }

  const ranked = groupAndRankDocs(parsed)
  if (configuredCacheTtlMs > 0) {
    bucket.docs = ranked
  }
  return ranked
}

/**
 * 扫描单个项目 codeRoots 下的全语言文本源码文件，支持按 scope 与 language 过滤（带短 TTL 缓存）
 */
export async function scanProjectCodeFiles(
  project: ProjectConfig,
  scope: CodeSearchScope = 'all',
  language?: string,
): Promise<WalkedFile[]> {
  const cacheKey = `${project.id}::${project.root}::code::${project.codeRoots.join(',')}`
  const bucket = getOrCreateCacheBucket(cacheKey)

  let allFiles = bucket.codeFiles
  if (!allFiles) {
    const perRootFiles = await Promise.all(
      project.codeRoots.map((rootDir) =>
        walkDirectoryFilesAsync(project.root, rootDir, isSupportedCodeFile),
      ),
    )

    const seen = new Set<string>()
    const merged: WalkedFile[] = []
    for (const walked of perRootFiles) {
      for (const item of walked) {
        if (seen.has(item.relativePath)) continue
        seen.add(item.relativePath)
        merged.push(item)
      }
    }
    allFiles = merged.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
    if (configuredCacheTtlMs > 0) {
      bucket.codeFiles = allFiles
    }
  }

  let scopedFiles = allFiles
  if (scope !== 'all') {
    const apiRe = /(api|route|router|handler|controller|endpoint|service|server|grpc|rpc|proto)/i
    const typesRe = /(type|model|schema|dto|vo|entity|domain|contract|proto|graphql|interface)/i
    const testsRe = /(test|spec|e2e)/i
    const coreRe = /^(src|app|pkg|internal|cmd|lib|core)(\/|$)/i

    const matchedRoots = project.codeRoots.filter((rootDir) => {
      if (scope === 'api') return apiRe.test(rootDir) && !testsRe.test(rootDir)
      if (scope === 'types') return typesRe.test(rootDir)
      if (scope === 'tests') return testsRe.test(rootDir)
      if (scope === 'core') return coreRe.test(rootDir)
      return true
    })

    scopedFiles = allFiles.filter((file) => {
      if (
        matchedRoots.some(
          (rootDir) => file.relativePath === rootDir || file.relativePath.startsWith(`${rootDir}/`),
        )
      ) {
        return true
      }
      // 当项目直接配了顶层目录（如 src 或 internal）时，按文件相对路径二次匹配 scope
      if (scope === 'api') return apiRe.test(file.relativePath) && !testsRe.test(file.relativePath)
      if (scope === 'types') return typesRe.test(file.relativePath)
      if (scope === 'tests') return testsRe.test(file.relativePath)
      if (scope === 'core') return coreRe.test(file.relativePath)
      return false
    })
  }

  const normalizedLang = language?.trim().toLowerCase()
  if (normalizedLang) {
    return scopedFiles.filter((f) => f.language.toLowerCase() === normalizedLang)
  }

  return scopedFiles
}

/**
 * 只读查询项目当前 Git 分支与最新提交信息（带缓存）
 */
export async function getGitHeadInfo(project: ProjectConfig): Promise<{
  branch: string | null
  lastCommit: string | null
}> {
  const cacheKey = `${project.id}::${project.root}::git`
  const bucket = getOrCreateCacheBucket(cacheKey)
  if (bucket.git) {
    return bucket.git
  }

  try {
    const [branchRes, logRes] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: project.root,
        timeout: 3000,
      }),
      execFileAsync('git', ['log', '-1', '--pretty=format:%h %ad %s', '--date=short'], {
        cwd: project.root,
        timeout: 3000,
      }),
    ])
    const info = {
      branch: branchRes.stdout.trim() || null,
      lastCommit: logRes.stdout.trim() || null,
    }
    if (configuredCacheTtlMs > 0) {
      bucket.git = info
    }
    return info
  } catch {
    return { branch: null, lastCommit: null }
  }
}

/**
 * 汇总项目概览信息
 */
export async function getProjectSummaries(projects: Array<ProjectConfig | ProjectRuntimeEntry>) {
  return Promise.all(
    projects.map(async (proj) => {
      const runtimeStatus = 'status' in proj ? proj.status : 'ready'
      const statusError = 'statusError' in proj ? proj.statusError : null

      if (runtimeStatus !== 'ready') {
        return {
          id: proj.id,
          name: proj.name,
          stack: proj.stack,
          status: runtimeStatus,
          statusError,
          docsRoots: proj.docsRoots,
          codeRoots: proj.codeRoots,
          gitBranch: null,
          lastCommit: null,
          totalDocFiles: 0,
          latestDocGroups: 0,
          totalCodeFiles: 0,
          languages: [] as Array<{ language: string; files: number }>,
        }
      }

      const [git, docs, codeFiles] = await Promise.all([
        getGitHeadInfo(proj),
        scanProjectGroupedDocs(proj),
        scanProjectCodeFiles(proj, 'all'),
      ])
      const latestDocsCount = docs.filter((d) => d.isLatest).length
      const langCounts = new Map<string, number>()
      for (const f of codeFiles) {
        langCounts.set(f.language, (langCounts.get(f.language) ?? 0) + 1)
      }
      const languages = Array.from(langCounts.entries())
        .map(([language, files]) => ({ language, files }))
        .sort((a, b) => b.files - a.files || a.language.localeCompare(b.language))
        .slice(0, 8)

      return {
        id: proj.id,
        name: proj.name,
        stack: proj.stack,
        status: runtimeStatus,
        statusError,
        docsRoots: proj.docsRoots,
        codeRoots: proj.codeRoots,
        gitBranch: git.branch,
        lastCommit: git.lastCommit,
        totalDocFiles: docs.length,
        latestDocGroups: latestDocsCount,
        totalCodeFiles: codeFiles.length,
        languages,
      }
    }),
  )
}

/**
 * 按条件列出接口文档清单（默认仅返回同模块最新版）
 */
export async function listApiDocs(
  projects: ProjectConfig[],
  opts: {
    projectId?: string
    keyword?: string
    onlyLatest?: boolean
    limit?: number
  },
) {
  const onlyLatest = opts.onlyLatest ?? true
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 300)
  const keywords = (opts.keyword ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  const targetProjects = opts.projectId
    ? projects.filter((p) => p.id === opts.projectId)
    : projects

  if (opts.projectId && targetProjects.length === 0) {
    throw new Error(`未找到项目：${opts.projectId}`)
  }

  const groupedPerProject = await Promise.all(targetProjects.map((p) => scanProjectGroupedDocs(p)))

  const items: Array<{
    projectId: string
    relativePath: string
    baseName: string
    ext: string
    versionText: string | null
    dateSuffix: string | null
    isLatest: boolean
    isDuplicateCopy: boolean
    olderVersionCount: number
    newerVersionCount: number
    otherVersions: string[]
    mtimeIso: string
    sizeBytes: number
    largeFile: boolean
  }> = []

  for (const grouped of groupedPerProject) {
    for (const doc of grouped) {
      if (onlyLatest && !doc.isLatest) {
        continue
      }
      if (keywords.length > 0) {
        const hay = `${doc.relativePath} ${doc.baseName}`.toLowerCase()
        if (!keywords.every((kw) => hay.includes(kw))) {
          continue
        }
      }
      items.push({
        projectId: doc.projectId,
        relativePath: doc.relativePath,
        baseName: doc.baseName,
        ext: doc.ext,
        versionText: doc.versionText,
        dateSuffix: doc.dateSuffix,
        isLatest: doc.isLatest,
        isDuplicateCopy: doc.isDuplicateCopy,
        olderVersionCount: doc.olderVersionCount,
        newerVersionCount: doc.newerVersionCount,
        otherVersions: doc.otherVersions.map((v) => v.relativePath),
        mtimeIso: new Date(doc.mtimeMs).toISOString(),
        sizeBytes: doc.sizeBytes,
        largeFile: doc.sizeBytes > NORMAL_READ_MAX_BYTES,
      })
    }
  }

  const truncated = items.length > limit
  return {
    totalMatched: items.length,
    returnedCount: Math.min(items.length, limit),
    truncated,
    onlyLatest,
    items: items.slice(0, limit),
  }
}

/**
 * 使用流式逐行读取文件（支持 512KB~10MB 大型 OpenAPI / 文档按行切片读取，避免整文件 OOM）
 */
async function readLinesFromFile(
  realPath: string,
  startLine: number,
  maxLines: number,
): Promise<{
  totalLines: number
  startLine: number
  endLine: number
  hasMore: boolean
  largeFile: boolean
  sizeBytes: number
  redactedCount: number
  content: string
}> {
  const stat = await fsp.stat(realPath)
  if (!stat.isFile()) {
    throw new Error('目标路径不是普通文件')
  }
  if (stat.size > STREAM_READ_MAX_BYTES) {
    throw new Error(
      `文件体积超过安全上限（${stat.size} bytes > ${STREAM_READ_MAX_BYTES} bytes），请缩小范围或检索关键字`,
    )
  }

  const safeStart = Math.max(1, startLine)
  const safeLimit = Math.min(Math.max(1, maxLines), MAX_LINES_PER_READ)
  const targetEnd = safeStart + safeLimit - 1
  const largeFile = stat.size > NORMAL_READ_MAX_BYTES

  if (!largeFile) {
    const raw = await fsp.readFile(realPath, 'utf8')
    if (raw.includes('\u0000')) {
      throw new Error('检测到二进制内容，拒绝读取')
    }
    const lines = raw.split(/\r?\n/)
    const startIdx = safeStart - 1
    const slice = lines.slice(startIdx, startIdx + safeLimit)
    const endLine = startIdx + slice.length
    const redacted = redactSensitiveText(slice.join('\n'))
    return {
      totalLines: lines.length,
      startLine: safeStart,
      endLine,
      hasMore: endLine < lines.length,
      largeFile: false,
      sizeBytes: stat.size,
      redactedCount: redacted.redactedCount,
      content: redacted.text,
    }
  }

  // >512KB 大文件走流式逐行扫描（只保留目标窗口行）
  const selected: string[] = []
  let lineNo = 0
  let binaryChecked = false

  const stream = fs.createReadStream(realPath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      if (!binaryChecked) {
        binaryChecked = true
        if (line.includes('\u0000')) {
          throw new Error('检测到二进制内容，拒绝读取')
        }
      }
      lineNo += 1
      if (lineNo >= safeStart && lineNo <= targetEnd) {
        selected.push(line)
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  const endLine = safeStart - 1 + selected.length
  const redacted = redactSensitiveText(selected.join('\n'))
  return {
    totalLines: lineNo,
    startLine: safeStart,
    endLine,
    hasMore: endLine < lineNo,
    largeFile: true,
    sizeBytes: stat.size,
    redactedCount: redacted.redactedCount,
    content: redacted.text,
  }
}

/**
 * 流式提取大文档或普通文档的结构大纲（Markdown 标题 / OpenAPI paths）
 */
export async function extractDocOutline(
  realPath: string,
  ext: string,
): Promise<{ totalLines: number; sections: DocSectionItem[] }> {
  const stat = await fsp.stat(realPath)
  if (stat.size > STREAM_READ_MAX_BYTES) {
    throw new Error(`文件超过大纲解析上限（${STREAM_READ_MAX_BYTES} bytes）`)
  }

  const sections: DocSectionItem[] = []
  let totalLines = 0
  let inPathsBlock = false
  let pathsIndent = -1
  let inCodeFence = false

  const stream = fs.createReadStream(realPath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      totalLines += 1
      if (ext === '.md' || ext === '.txt') {
        if (/^```/.test(line.trim())) {
          inCodeFence = !inCodeFence
          continue
        }
        if (inCodeFence) continue
        const m = line.match(/^(#{1,4})\s+(.+?)\s*$/)
        if (m) {
          sections.push({
            level: m[1].length,
            title: m[2].replace(/\s+#+$/, ''),
            startLine: totalLines,
            endLine: totalLines,
            kind: 'heading',
          })
        }
      } else if (ext === '.json') {
        const pathMatch = line.match(/^\s*"(\/[^"\s]+)"\s*:\s*\{/)
        if (pathMatch) {
          sections.push({
            level: 2,
            title: pathMatch[1],
            startLine: totalLines,
            endLine: totalLines,
            kind: 'openapi_path',
          })
        }
      } else if (ext === '.yaml' || ext === '.yml') {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const indent = line.length - line.trimStart().length
        if (/^paths\s*:/.test(trimmed)) {
          inPathsBlock = true
          pathsIndent = indent
          continue
        }
        if (inPathsBlock && indent <= pathsIndent && !trimmed.startsWith('-')) {
          inPathsBlock = false
        }
        if (inPathsBlock) {
          const yMatch = line.match(/^\s+["']?(\/[^"':\s]+)["']?\s*:/)
          if (yMatch) {
            sections.push({
              level: 2,
              title: yMatch[1],
              startLine: totalLines,
              endLine: totalLines,
              kind: 'openapi_path',
            })
          }
        }
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  for (let i = 0; i < sections.length; i++) {
    const next = sections[i + 1]
    sections[i].endLine = next ? Math.max(sections[i].startLine, next.startLine - 1) : totalLines
  }

  return { totalLines, sections }
}

/**
 * 读取指定前端项目的接口文档（支持分页、仅看大纲 outlineOnly、按标题/接口路径切片 section）
 */
export async function readApiDoc(
  project: ProjectConfig,
  relPath: string,
  startLineOrOpts:
    | number
    | {
        startLine?: number
        maxLines?: number
        outlineOnly?: boolean
        section?: string
      } = 1,
  maxLinesArg = 250,
) {
  const opts =
    typeof startLineOrOpts === 'number'
      ? { startLine: startLineOrOpts, maxLines: maxLinesArg }
      : startLineOrOpts

  const { realPath, normalizedRelPath } = assertSafeRelativePath(
    project.root,
    project.docsRoots,
    relPath,
  )

  if (!isSupportedDocFile(normalizedRelPath)) {
    throw new Error(`不支持读取该文档格式：${normalizedRelPath}`)
  }

  const grouped = await scanProjectGroupedDocs(project)
  const docMeta = grouped.find((d) => d.relativePath === normalizedRelPath)
  const ext = path.posix.extname(normalizedRelPath).toLowerCase()

  let warning: string | null = null
  if (docMeta && !docMeta.isLatest) {
    warning = `注意：当前读取的是历史版本文档，同模块存在更新版本：${docMeta.latestPath}`
  } else if (docMeta?.isDuplicateCopy) {
    warning = '注意：当前文件名带有副本后缀 (n)，请确认是否仍为约定最新稿。'
  }

  const baseMeta = {
    projectId: project.id,
    path: normalizedRelPath,
    isLatest: docMeta?.isLatest ?? true,
    latestPath: docMeta?.latestPath ?? normalizedRelPath,
    versionText: docMeta?.versionText ?? null,
    dateSuffix: docMeta?.dateSuffix ?? null,
    warning,
    otherVersions: docMeta?.otherVersions.map((v) => v.relativePath) ?? [],
  }

  if (opts.outlineOnly) {
    const outline = await extractDocOutline(realPath, ext)
    return {
      ...baseMeta,
      mode: 'outline' as const,
      totalLines: outline.totalLines,
      sectionCount: outline.sections.length,
      sections: outline.sections.slice(0, 200),
      truncatedSections: outline.sections.length > 200,
    }
  }

  let effectiveStart = opts.startLine ?? 1
  let effectiveMax = opts.maxLines ?? 250
  let matchedSection: DocSectionItem | null = null

  if (opts.section && opts.section.trim()) {
    const needle = opts.section.trim().toLowerCase()
    const outline = await extractDocOutline(realPath, ext)
    const found =
      outline.sections.find((s) => s.title.toLowerCase() === needle) ??
      outline.sections.find((s) => s.title.toLowerCase().includes(needle))
    if (!found) {
      throw new Error(`未在文档 ${normalizedRelPath} 中找到匹配的章节或路径：${opts.section}`)
    }
    matchedSection = found
    effectiveStart = found.startLine
    effectiveMax = Math.min(
      Math.max(1, found.endLine - found.startLine + 1),
      opts.maxLines ?? 250,
    )
  }

  const page = await readLinesFromFile(realPath, effectiveStart, effectiveMax)
  return {
    ...baseMeta,
    mode: matchedSection ? ('section' as const) : ('read' as const),
    ...(matchedSection ? { matchedSection } : {}),
    ...page,
  }
}

export interface FileSearchMatch {
  projectId: string
  path: string
  line: number
  snippet: string
  context?: string[]
  isLatest?: boolean
  latestPath?: string
}

function buildLineMatcher(
  query: string,
  matchMode: SearchMatchMode,
  regexFlag: boolean,
): (lineLower: string, rawLine: string) => boolean {
  const mode: SearchMatchMode = regexFlag ? 'regex' : matchMode
  const trimmed = query.trim()
  if (!trimmed) {
    throw new Error('搜索关键字 query 不能为空')
  }

  if (mode === 'regex') {
    let re: RegExp
    try {
      re = new RegExp(trimmed, 'i')
    } catch (err) {
      throw new Error(`无效的正则表达式：${err instanceof Error ? err.message : String(err)}`)
    }
    return (_lower, raw) => re.test(raw)
  }

  if (mode === 'all_terms' || mode === 'any_term') {
    const terms = trimmed
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    if (terms.length === 0) throw new Error('搜索关键字 query 不能为空')
    return mode === 'all_terms'
      ? (lower) => terms.every((t) => lower.includes(t))
      : (lower) => terms.some((t) => lower.includes(t))
  }

  const needle = trimmed.toLowerCase()
  return (lower) => lower.includes(needle)
}

/**
 * 在文本文件列表中执行智能搜索（支持普通/多词/正则、上下文行与流式大文件搜索）
 */
async function searchInFilesAsync(
  files: Array<{
    projectId: string
    relativePath: string
    absPath: string
    sizeBytes: number
    isLatest?: boolean
    latestPath?: string
  }>,
  opts: {
    query: string
    maxMatches: number
    matchMode?: SearchMatchMode
    regex?: boolean
    contextLines?: number
    filePattern?: string
  },
) {
  const matcher = buildLineMatcher(opts.query, opts.matchMode ?? 'substring', Boolean(opts.regex))
  const safeMax = Math.min(Math.max(1, opts.maxMatches), 100)
  const ctxRadius = Math.min(Math.max(0, opts.contextLines ?? 0), 5)
  const fileNeedle = opts.filePattern?.trim().toLowerCase()

  const filteredFiles = fileNeedle
    ? files.filter((f) => f.relativePath.toLowerCase().includes(fileNeedle))
    : files

  const matches: FileSearchMatch[] = []

  for (const file of filteredFiles) {
    if (file.sizeBytes > STREAM_READ_MAX_BYTES) continue

    if (file.sizeBytes <= NORMAL_READ_MAX_BYTES) {
      let raw: string
      try {
        raw = await fsp.readFile(file.absPath, 'utf8')
      } catch {
        continue
      }
      if (raw.includes('\u0000')) continue

      const lines = raw.split(/\r?\n/)
      for (let idx = 0; idx < lines.length; idx++) {
        const lineText = lines[idx]
        if (matcher(lineText.toLowerCase(), lineText)) {
          const snippet = redactSensitiveText(lineText.trim().slice(0, 240)).text
          const matchItem: FileSearchMatch = {
            projectId: file.projectId,
            path: file.relativePath,
            line: idx + 1,
            snippet,
            ...(file.isLatest !== undefined ? { isLatest: file.isLatest } : {}),
            ...(file.latestPath !== undefined ? { latestPath: file.latestPath } : {}),
          }
          if (ctxRadius > 0) {
            const from = Math.max(0, idx - ctxRadius)
            const to = Math.min(lines.length, idx + ctxRadius + 1)
            matchItem.context = lines
              .slice(from, to)
              .map((l, offset) => `${from + offset + 1}: ${redactSensitiveText(l).text}`)
          }
          matches.push(matchItem)
          if (matches.length >= safeMax) {
            return {
              query: opts.query,
              truncated: true,
              matchCount: matches.length,
              matches,
            }
          }
        }
      }
    } else {
      // >512KB 大文件流式逐行搜索
      const ringBefore: Array<{ line: number; text: string }> = []
      const pendingContext: Array<{ item: FileSearchMatch; remainingAfter: number }> = []
      let lineNo = 0
      let binaryChecked = false

      const stream = fs.createReadStream(file.absPath, { encoding: 'utf8' })
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
      try {
        for await (const lineText of rl) {
          if (!binaryChecked) {
            binaryChecked = true
            if (lineText.includes('\u0000')) break
          }
          lineNo += 1

          // 补全前续命中行的后置上下文
          for (const pending of pendingContext) {
            if (pending.remainingAfter > 0) {
              pending.item.context?.push(`${lineNo}: ${redactSensitiveText(lineText).text}`)
              pending.remainingAfter -= 1
            }
          }

          if (matches.length < safeMax && matcher(lineText.toLowerCase(), lineText)) {
            const snippet = redactSensitiveText(lineText.trim().slice(0, 240)).text
            const matchItem: FileSearchMatch = {
              projectId: file.projectId,
              path: file.relativePath,
              line: lineNo,
              snippet,
              ...(file.isLatest !== undefined ? { isLatest: file.isLatest } : {}),
              ...(file.latestPath !== undefined ? { latestPath: file.latestPath } : {}),
            }
            if (ctxRadius > 0) {
              matchItem.context = [
                ...ringBefore.map((b) => `${b.line}: ${redactSensitiveText(b.text).text}`),
                `${lineNo}: ${redactSensitiveText(lineText).text}`,
              ]
              pendingContext.push({ item: matchItem, remainingAfter: ctxRadius })
            }
            matches.push(matchItem)
          }

          if (ctxRadius > 0) {
            ringBefore.push({ line: lineNo, text: lineText })
            if (ringBefore.length > ctxRadius) ringBefore.shift()
          }

          if (
            matches.length >= safeMax &&
            pendingContext.every((p) => p.remainingAfter <= 0)
          ) {
            return {
              query: opts.query,
              truncated: true,
              matchCount: matches.length,
              matches,
            }
          }
        }
      } finally {
        rl.close()
        stream.destroy()
      }
    }
  }

  return {
    query: opts.query,
    truncated: false,
    matchCount: matches.length,
    matches,
  }
}

/**
 * 全文搜索 docs/api 文档（默认仅搜索同模块最新版本）
 */
export async function searchApiDocs(
  projects: ProjectConfig[],
  opts: {
    projectId?: string
    query: string
    onlyLatest?: boolean
    maxMatches?: number
    matchMode?: SearchMatchMode
    regex?: boolean
    contextLines?: number
    filePattern?: string
  },
) {
  const onlyLatest = opts.onlyLatest ?? true
  const targetProjects = opts.projectId
    ? projects.filter((p) => p.id === opts.projectId)
    : projects

  if (opts.projectId && targetProjects.length === 0) {
    throw new Error(`未找到项目：${opts.projectId}`)
  }

  const groupedPerProject = await Promise.all(targetProjects.map((p) => scanProjectGroupedDocs(p)))
  const searchableFiles: Array<{
    projectId: string
    relativePath: string
    absPath: string
    sizeBytes: number
    isLatest: boolean
    latestPath: string
  }> = []

  for (let i = 0; i < targetProjects.length; i++) {
    const proj = targetProjects[i]
    for (const doc of groupedPerProject[i]) {
      if (onlyLatest && !doc.isLatest) continue
      searchableFiles.push({
        projectId: proj.id,
        relativePath: doc.relativePath,
        absPath: path.join(proj.root, doc.relativePath),
        sizeBytes: doc.sizeBytes,
        isLatest: doc.isLatest,
        latestPath: doc.latestPath,
      })
    }
  }

  const result = await searchInFilesAsync(searchableFiles, {
    query: opts.query,
    maxMatches: opts.maxMatches ?? 30,
    matchMode: opts.matchMode,
    regex: opts.regex,
    contextLines: opts.contextLines,
    filePattern: opts.filePattern,
  })

  return {
    onlyLatest,
    ...result,
  }
}

/**
 * 在白名单全语言源码目录中检索接口路径、函数名或类型定义
 */
export async function searchCode(
  projects: ProjectConfig[],
  opts: {
    projectId?: string
    query: string
    scope?: CodeSearchScope
    language?: string
    maxMatches?: number
    matchMode?: SearchMatchMode
    regex?: boolean
    contextLines?: number
    filePattern?: string
  },
) {
  const scope = opts.scope ?? 'all'
  const targetProjects = opts.projectId
    ? projects.filter((p) => p.id === opts.projectId)
    : projects

  if (opts.projectId && targetProjects.length === 0) {
    throw new Error(`未找到项目：${opts.projectId}`)
  }

  const filesPerProject = await Promise.all(
    targetProjects.map((proj) => scanProjectCodeFiles(proj, scope, opts.language)),
  )
  const searchableFiles: Array<{
    projectId: string
    relativePath: string
    absPath: string
    sizeBytes: number
  }> = []

  for (let i = 0; i < targetProjects.length; i++) {
    const proj = targetProjects[i]
    for (const file of filesPerProject[i]) {
      searchableFiles.push({
        projectId: proj.id,
        relativePath: file.relativePath,
        absPath: file.absPath,
        sizeBytes: file.sizeBytes,
      })
    }
  }

  const result = await searchInFilesAsync(searchableFiles, {
    query: opts.query,
    maxMatches: opts.maxMatches ?? 40,
    matchMode: opts.matchMode,
    regex: opts.regex,
    contextLines: opts.contextLines,
    filePattern: opts.filePattern,
  })

  return {
    scope,
    ...(opts.language ? { language: opts.language } : {}),
    ...result,
  }
}

/**
 * 读取指定白名单代码文件内容，或当不传 path 时列出可读取的代码文件目录清单
 */
export async function readCode(
  project: ProjectConfig,
  opts: {
    path?: string
    directory?: string
    language?: string
    startLine?: number
    maxLines?: number
    limit?: number
  },
) {
  if (!opts.path) {
    const allFiles = await scanProjectCodeFiles(project, 'all', opts.language)
    const dirPrefix = opts.directory?.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const filtered = dirPrefix
      ? allFiles.filter(
          (f) => f.relativePath === dirPrefix || f.relativePath.startsWith(`${dirPrefix}/`),
        )
      : allFiles
    const limit = Math.min(Math.max(opts.limit ?? 150, 1), 400)
    return {
      mode: 'list' as const,
      projectId: project.id,
      allowedRoots: project.codeRoots,
      directoryFilter: dirPrefix || null,
      languageFilter: opts.language?.trim() || null,
      totalFiles: filtered.length,
      truncated: filtered.length > limit,
      files: filtered.slice(0, limit).map((f) => ({
        path: f.relativePath,
        language: f.language,
        sizeBytes: f.sizeBytes,
        largeFile: f.sizeBytes > NORMAL_READ_MAX_BYTES,
      })),
    }
  }

  const { realPath, normalizedRelPath } = assertSafeRelativePath(
    project.root,
    project.codeRoots,
    opts.path,
  )

  const page = await readLinesFromFile(realPath, opts.startLine ?? 1, opts.maxLines ?? 250)
  return {
    mode: 'read' as const,
    projectId: project.id,
    path: normalizedRelPath,
    language: detectLanguageByPath(normalizedRelPath),
    ...page,
  }
}

/**
 * 项目白名单健康与文档版本分组体检（供 Web 管理面板诊断缺失目录、大文件与重复副本）
 */
export async function inspectProjectHealth(project: ProjectRuntimeEntry) {
  if (project.status !== 'ready') {
    return {
      projectId: project.id,
      status: project.status,
      statusError: project.statusError,
      missingDocsRoots: project.docsRoots,
      missingCodeRoots: project.codeRoots,
      largeFiles: [],
      duplicateCopies: [],
      versionedGroups: [],
    }
  }

  const checkRoots = async (roots: string[]) => {
    const missing: string[] = []
    for (const r of roots) {
      const abs = path.resolve(project.root, r)
      try {
        const st = await fsp.stat(abs)
        if (!st.isDirectory()) missing.push(r)
      } catch {
        missing.push(r)
      }
    }
    return missing
  }

  const [missingDocsRoots, missingCodeRoots, docs, codeFiles] = await Promise.all([
    checkRoots(project.docsRoots),
    checkRoots(project.codeRoots),
    scanProjectGroupedDocs(project),
    scanProjectCodeFiles(project, 'all'),
  ])

  const largeFiles = [
    ...docs
      .filter((d) => d.sizeBytes > NORMAL_READ_MAX_BYTES)
      .map((d) => ({ kind: 'doc' as const, path: d.relativePath, sizeBytes: d.sizeBytes })),
    ...codeFiles
      .filter((c) => c.sizeBytes > NORMAL_READ_MAX_BYTES)
      .map((c) => ({ kind: 'code' as const, path: c.relativePath, sizeBytes: c.sizeBytes })),
  ]

  const duplicateCopies = docs
    .filter((d) => d.isDuplicateCopy)
    .map((d) => ({
      path: d.relativePath,
      copyNumber: d.copyNumber,
      latestPath: d.latestPath,
    }))

  const versionedGroups = docs
    .filter((d) => d.isLatest && d.otherVersions.length > 0)
    .map((d) => ({
      groupKey: d.groupKey,
      latestPath: d.relativePath,
      latestVersion: d.versionText,
      otherCount: d.otherVersions.length,
      others: d.otherVersions.map((o) => o.relativePath),
    }))

  return {
    projectId: project.id,
    status: project.status,
    statusError: project.statusError,
    missingDocsRoots,
    missingCodeRoots,
    largeFiles,
    duplicateCopies,
    versionedGroups,
  }
}

export { escapeRegExp }

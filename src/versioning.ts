import path from 'node:path'

export type VersionTuple = [number, number, number]

export interface ParsedDocIdentity {
  /** 原始相对路径（使用 / 分隔） */
  relativePath: string
  /** 所属项目 id */
  projectId: string
  /** 同模块归并键：规范化相对目录 + '/' + 清洗后的小写基础名 + 扩展名 */
  groupKey: string
  /** 清洗后的展示名（不含版本号、日期、副本后缀和扩展名） */
  baseName: string
  /** 扩展名（含点，小写） */
  ext: string
  /** 解析出的版本号字符串（如 2.3.0 或 2.3.0-beta.1） */
  versionText: string | null
  /** 规范化三元组 [major, minor, patch] */
  versionTuple: VersionTuple | null
  /** 预发布标识（如 beta.1、rc.2），null 表示正式版 */
  prerelease: string | null
  /** 提取到的日期后缀（YYYY-MM-DD） */
  dateSuffix: string | null
  /** 副本编号，例如 ticket-api(1).md -> 1 */
  copyNumber: number
  /** 是否带有 (1)/(2) 或 （1）/（2） 这类重复副本标记 */
  isDuplicateCopy: boolean
  /** 文件修改时间戳（ms） */
  mtimeMs: number
  /** 文件大小（bytes） */
  sizeBytes: number
}

export interface GroupedDocEntry extends ParsedDocIdentity {
  isLatest: boolean
  latestPath: string
  olderVersionCount: number
  newerVersionCount: number
  otherVersionCount: number
  otherVersions: Array<{
    relativePath: string
    versionText: string | null
    dateSuffix: string | null
    isDuplicateCopy: boolean
    copyNumber: number
    mtimeMs: number
  }>
}

const SUPPORTED_DOC_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.patch'])

/**
 * 判断文件是否为受支持的文档格式
 */
export function isSupportedDocFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  return SUPPORTED_DOC_EXTS.has(ext)
}

function parseVersionString(rawVersion: string, rawPre?: string): {
  versionText: string
  versionTuple: VersionTuple
  prerelease: string | null
} {
  const parts = rawVersion.split('.').map((n) => Number.parseInt(n, 10))
  const tuple: VersionTuple = [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0]
  const pre = rawPre ? rawPre.trim().toLowerCase() : null
  const versionText = pre ? `${rawVersion}-${pre}` : rawVersion
  return {
    versionText,
    versionTuple: tuple,
    prerelease: pre,
  }
}

function normalizeDateString(raw: string): string | null {
  const dashed = raw.match(/^(\d{4})[-.](\d{2})[-.](\d{2})$/)
  if (dashed) {
    return `${dashed[1]}-${dashed[2]}-${dashed[3]}`
  }
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (compact) {
    const year = Number.parseInt(compact[1], 10)
    const month = Number.parseInt(compact[2], 10)
    const day = Number.parseInt(compact[3], 10)
    if (year >= 2000 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${compact[1]}-${compact[2]}-${compact[3]}`
    }
  }
  return null
}

/**
 * 从路径目录段中提取目录级版本（如 docs/api/v2/order.md -> dirVersion & 归一化目录）
 */
function normalizeDirWithVersion(dirPart: string): {
  normalizedDirKey: string
  dirVersionText: string | null
  dirVersionTuple: VersionTuple | null
} {
  if (!dirPart || dirPart === '.') {
    return { normalizedDirKey: '', dirVersionText: null, dirVersionTuple: null }
  }
  const segments = dirPart.split('/').filter(Boolean)
  let dirVersionText: string | null = null
  let dirVersionTuple: VersionTuple | null = null

  const normalizedSegments = segments.map((seg) => {
    const verSeg = seg.match(/^v(\d+(?:\.\d+(?:\.\d+)?)?)$/i)
    if (verSeg?.[1] && !dirVersionTuple) {
      const parsed = parseVersionString(verSeg[1])
      dirVersionText = parsed.versionText
      dirVersionTuple = parsed.versionTuple
      return '<ver>'
    }
    return seg.toLowerCase()
  })

  return {
    normalizedDirKey: normalizedSegments.join('/'),
    dirVersionText,
    dirVersionTuple,
  }
}

/**
 * 解析单个文档路径的版本号、日期后缀与副本编号
 */
export function parseDocIdentity(params: {
  projectId: string
  relativePath: string
  mtimeMs: number
  sizeBytes: number
}): ParsedDocIdentity {
  const normalizedRel = params.relativePath.replace(/\\/g, '/')
  const dirPart = path.posix.dirname(normalizedRel)
  const ext = path.posix.extname(normalizedRel).toLowerCase()
  let stem = path.posix.basename(normalizedRel, path.posix.extname(normalizedRel))

  // 1. 提取并剥离半角/全角副本标记，如 (1)、（2）
  let copyNumber = 0
  let isDuplicateCopy = false
  const copyMatch = stem.match(/\s*[（(](\d+)[)）]$/)
  if (copyMatch?.[1]) {
    copyNumber = Number.parseInt(copyMatch[1], 10)
    isDuplicateCopy = true
    stem = stem.slice(0, copyMatch.index).trimEnd()
  }

  // 2. 提取并剥离版本号（支持 _v2.3.0、-v1.1.0-beta.1、-1.1、_v2）
  let versionText: string | null = null
  let versionTuple: VersionTuple | null = null
  let prerelease: string | null = null

  const extractVersionSuffix = (text: string) => {
    const multiPart = text.match(
      /[_\-]v?(\d+\.\d+(?:\.\d+)?)(?:-(alpha|beta|rc)(?:\.(\d+))?)?$/i,
    )
    if (multiPart?.[1]) {
      const preLabel = multiPart[2]
        ? multiPart[3]
          ? `${multiPart[2]}.${multiPart[3]}`
          : multiPart[2]
        : undefined
      return {
        index: multiPart.index!,
        ...parseVersionString(multiPart[1], preLabel),
      }
    }
    const singleMajor = text.match(/[_\-]v(\d+)(?:-(alpha|beta|rc)(?:\.(\d+))?)?$/i)
    if (singleMajor?.[1]) {
      const preLabel = singleMajor[2]
        ? singleMajor[3]
          ? `${singleMajor[2]}.${singleMajor[3]}`
          : singleMajor[2]
        : undefined
      return {
        index: singleMajor.index!,
        ...parseVersionString(singleMajor[1], preLabel),
      }
    }
    return null
  }

  const firstVer = extractVersionSuffix(stem)
  if (firstVer) {
    versionText = firstVer.versionText
    versionTuple = firstVer.versionTuple
    prerelease = firstVer.prerelease
    stem = stem.slice(0, firstVer.index).trimEnd()
  }

  // 3. 提取并剥离日期后缀，如 -2026-10-26、_2026.11.20、_20261120
  let dateSuffix: string | null = null
  const dateMatch = stem.match(/[_\-](\d{4}[-.]\d{2}[-.]\d{2}|\d{8})$/)
  if (dateMatch?.[1]) {
    const normalizedDate = normalizeDateString(dateMatch[1])
    if (normalizedDate) {
      dateSuffix = normalizedDate
      stem = stem.slice(0, dateMatch.index).trimEnd()
    }
  }

  // 若日期之前剥完后又露出了版本号，再尝试提取一次版本号
  if (!versionTuple) {
    const secondVer = extractVersionSuffix(stem)
    if (secondVer) {
      versionText = secondVer.versionText
      versionTuple = secondVer.versionTuple
      prerelease = secondVer.prerelease
      stem = stem.slice(0, secondVer.index).trimEnd()
    }
  }

  // 4. 若文件名未含版本号，尝试识别目录级版本（如 docs/api/v2/order.md）
  const dirInfo = normalizeDirWithVersion(dirPart)
  if (!versionTuple && dirInfo.dirVersionTuple) {
    versionText = dirInfo.dirVersionText
    versionTuple = dirInfo.dirVersionTuple
  }

  const baseName = stem || path.posix.basename(normalizedRel, path.posix.extname(normalizedRel))
  const groupKey = `${dirInfo.normalizedDirKey}/${baseName.toLowerCase()}${ext}`

  return {
    relativePath: normalizedRel,
    projectId: params.projectId,
    groupKey,
    baseName,
    ext,
    versionText,
    versionTuple,
    prerelease,
    dateSuffix,
    copyNumber,
    isDuplicateCopy,
    mtimeMs: params.mtimeMs,
    sizeBytes: params.sizeBytes,
  }
}

/**
 * 比较两个版本号元组（返回 >0 表示 a 新于 b）
 */
export function compareVersionTuples(a: VersionTuple | null, b: VersionTuple | null): number {
  if (a && !b) return 1
  if (!a && b) return -1
  if (!a && !b) return 0
  if (a && b) {
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) {
        return a[i] - b[i]
      }
    }
  }
  return 0
}

function comparePrerelease(a: string | null, b: string | null): number {
  // 正式版（null）高于同号预发布版
  if (a === b) return 0
  if (!a && b) return 1
  if (a && !b) return -1
  return (a ?? '').localeCompare(b ?? '', undefined, { numeric: true })
}

/**
 * 同组内版本排序比较器（降序，排在 index 0 的即最新版）：
 * 1. 有版本号优先，版本号按 [major, minor, patch] 降序，同号正式版优先于预发布版；
 * 2. 日期后缀降序；
 * 3. mtimeMs 降序；
 * 4. copyNumber 降序（标记 isDuplicateCopy 给调用方参考）。
 */
export function compareDocRecencyDesc(a: ParsedDocIdentity, b: ParsedDocIdentity): number {
  const versionDiff = compareVersionTuples(b.versionTuple, a.versionTuple)
  if (versionDiff !== 0) {
    return versionDiff
  }

  if (a.versionTuple && b.versionTuple) {
    const preDiff = comparePrerelease(b.prerelease, a.prerelease)
    if (preDiff !== 0) {
      return preDiff
    }
  }

  if (a.dateSuffix !== b.dateSuffix) {
    if (a.dateSuffix && !b.dateSuffix) return -1
    if (!a.dateSuffix && b.dateSuffix) return 1
    if (a.dateSuffix && b.dateSuffix) {
      return b.dateSuffix.localeCompare(a.dateSuffix)
    }
  }

  if (b.mtimeMs !== a.mtimeMs) {
    return b.mtimeMs - a.mtimeMs
  }

  if (b.copyNumber !== a.copyNumber) {
    return b.copyNumber - a.copyNumber
  }

  return a.relativePath.localeCompare(b.relativePath)
}

/**
 * 将解析后的文档按 (projectId + groupKey) 归并，并标记每组的最新版
 */
export function groupAndRankDocs(docs: ParsedDocIdentity[]): GroupedDocEntry[] {
  const groups = new Map<string, ParsedDocIdentity[]>()
  for (const doc of docs) {
    const key = `${doc.projectId}::${doc.groupKey}`
    const list = groups.get(key)
    if (list) {
      list.push(doc)
    } else {
      groups.set(key, [doc])
    }
  }

  const result: GroupedDocEntry[] = []

  for (const members of groups.values()) {
    const sorted = [...members].sort(compareDocRecencyDesc)
    const latest = sorted[0]

    for (let i = 0; i < sorted.length; i++) {
      const current = sorted[i]
      const othersForCurrent = sorted
        .filter((item) => item.relativePath !== current.relativePath)
        .map((item) => ({
          relativePath: item.relativePath,
          versionText: item.versionText,
          dateSuffix: item.dateSuffix,
          isDuplicateCopy: item.isDuplicateCopy,
          copyNumber: item.copyNumber,
          mtimeMs: item.mtimeMs,
        }))

      result.push({
        ...current,
        isLatest: i === 0,
        latestPath: latest.relativePath,
        olderVersionCount: sorted.length - 1 - i,
        newerVersionCount: i,
        otherVersionCount: sorted.length - 1,
        otherVersions: othersForCurrent,
      })
    }
  }

  return result.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

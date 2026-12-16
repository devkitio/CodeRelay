import crypto from 'node:crypto'
import type { AstSymbolKind } from './ast-engine.js'
import {
  findCodeSymbols,
  getCodeFileOutline,
  getRecentChanges,
  inspectEndpoint,
  listAndCheckEndpoints,
} from './collab-analysis.js'
import type { ProjectRuntimeEntry } from './config.js'
import {
  getProjectSummaries,
  listApiDocs,
  readApiDoc,
  readCode,
  searchApiDocs,
  searchCode,
  type CodeSearchScope,
  type SearchMatchMode,
} from './scanner.js'
import { escapeRegExp } from './security.js'
import type { ProjectStore } from './store.js'

export type A2aTaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'canceled'
  | 'failed'

export interface A2aTextPart {
  kind: 'text'
  text: string
}

export interface A2aDataPart {
  kind: 'data'
  data: Record<string, unknown>
}

export type A2aPart = A2aTextPart | A2aDataPart

export interface A2aMessage {
  role: 'user' | 'agent'
  parts: A2aPart[]
  messageId?: string
}

export interface A2aArtifact {
  artifactId: string
  name: string
  description?: string
  parts: A2aPart[]
}

export interface A2aStatusRecord {
  state: A2aTaskState
  timestamp: string
  message?: A2aMessage
}

export interface A2aTask {
  id: string
  contextId: string
  kind: 'task'
  status: A2aStatusRecord
  history: A2aStatusRecord[]
  artifacts: A2aArtifact[]
  metadata?: Record<string, unknown>
}

export type A2aStreamEvent =
  | { kind: 'status-update'; taskId: string; contextId: string; status: A2aStatusRecord; final: boolean }
  | { kind: 'artifact-update'; taskId: string; contextId: string; artifact: A2aArtifact }

interface StructuredA2aInput {
  project?: string
  action?:
    | 'overview'
    | 'list_docs'
    | 'read_doc'
    | 'search_docs'
    | 'search_code'
    | 'read_code'
    | 'inspect_endpoint'
    | 'recent_changes'
    | 'list_endpoints'
    | 'file_outline'
    | 'find_symbol'
    | 'query'
  query?: string
  keyword?: string
  path?: string
  directory?: string
  limit?: number
  scope?: CodeSearchScope
  language?: string
  symbol?: string
  kind?: AstSymbolKind
  exact?: boolean
  onlyLatest?: boolean
  startLine?: number
  maxLines?: number
  outlineOnly?: boolean
  section?: string
  regex?: boolean
  matchMode?: SearchMatchMode
  contextLines?: number
  endpoint?: string
  checkDrift?: boolean
  since?: string
  includeDiff?: boolean
}

/**
 * 动态生成符合 A2A 规范的 Agent Card（绝不泄露本机磁盘绝对路径）
 */
export function buildAgentCard(store: ProjectStore, baseUrl: string) {
  const a2aProjects = store.listA2aEnabled()
  const cleanBase = baseUrl.replace(/\/+$/, '')

  return {
    name: 'code-relay-agent',
    description:
      'CodeRelay 全语言通用只读代码协作智能体，基于 Tree-sitter AST 向外部 Agent 提供跨语言源码/符号检索、接口契约聚合、端点漂移巡检与 Git 增量变更感知能力。',
    version: '2.0.0',
    url: `${cleanBase}/a2a`,
    protocolVersion: '0.2.5',
    provider: {
      organization: 'Code Engineering Workspace',
    },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    authentication: {
      schemes: ['Bearer'],
    },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills:
      a2aProjects.length > 0
        ? a2aProjects.map((proj) => ({
            id: `repo-${proj.id}`,
            name: `${proj.name} 代码与接口协查`,
            description:
              proj.description ||
              `只读查询 ${proj.name}（${proj.stack}）的最新版接口文档（${proj.docsRoots.join(', ')}）与源码目录（${proj.codeRoots.join(', ')}）。`,
            tags: ['code-relay', 'ast', 'api-contract', 'git-changes', 'drift-check', proj.id, proj.stack],
            examples: [
              `查询 ${proj.id} 支付模块最新接口文档`,
              `检索 ${proj.id} 中 /api/order 对应的请求/路由与模型定义`,
            ],
          }))
        : [
            {
              id: 'repo-none-enabled',
              name: '暂无启用 A2A 的项目',
              description: '管理员尚未在控制台开启任何代码项目的 A2A 访问权限。',
              tags: ['disabled'],
            },
          ],
  }
}

function makeAgentMessage(text: string): A2aMessage {
  return {
    role: 'agent',
    messageId: crypto.randomUUID(),
    parts: [{ kind: 'text', text }],
  }
}

function parseIncomingParts(parts: unknown): {
  rawText: string
  dataInput: StructuredA2aInput
} {
  const textChunks: string[] = []
  let dataInput: StructuredA2aInput = {}

  if (!Array.isArray(parts)) {
    return { rawText: '', dataInput }
  }

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    const record = part as Record<string, unknown>
    const kind = record.kind ?? record.type
    if (kind === 'text' && typeof record.text === 'string') {
      textChunks.push(record.text.trim())
    } else if (kind === 'data' && record.data && typeof record.data === 'object') {
      dataInput = { ...dataInput, ...(record.data as StructuredA2aInput) }
    }
  }

  return {
    rawText: textChunks.filter(Boolean).join('\n').trim(),
    dataInput,
  }
}

function inferProjectFromText(
  text: string,
  projects: ProjectRuntimeEntry[],
): ProjectRuntimeEntry | undefined {
  const lower = text.toLowerCase()
  // 按较长的 id/name 优先匹配，避免短前缀误命中
  const sorted = [...projects].sort(
    (a, b) => Math.max(b.id.length, b.name.length) - Math.max(a.id.length, a.name.length),
  )
  for (const proj of sorted) {
    if (lower.includes(proj.id.toLowerCase()) || lower.includes(proj.name.toLowerCase())) {
      return proj
    }
  }
  return undefined
}

function extractSearchTerms(rawText: string, projects: ProjectRuntimeEntry[]): string[] {
  let cleaned = rawText
  for (const proj of projects) {
    cleaned = cleaned
      .replace(new RegExp(escapeRegExp(proj.id), 'gi'), ' ')
      .replace(new RegExp(escapeRegExp(proj.name), 'gi'), ' ')
  }

  // 先识别带斜杠的 API 路径
  const apiPaths = cleaned.match(/\/[a-zA-Z0-9_\-./]+/g) ?? []

  // 移除常见自然语言虚词并用空格隔离中英文/符号，避免连续中文无法分词
  const stripped = cleaned
    .replace(
      /(请帮我|帮我|帮忙|查询|查看|检索|搜索|查一下|看看|核对|最新|接口文档|接口|文档|前端|代码|字段|类型|定义|是什么|有哪些|怎么传|最近|改动|变更|这个|的|吗|呢|一下|请问|与|和)/g,
      ' ',
    )
    .replace(/[，。？！、,.?!:："'`()[\]{}]/g, ' ')
    .replace(/([a-zA-Z0-9_-]+)/g, ' $1 ')
    .trim()

  const tokens = stripped
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)

  return Array.from(new Set([...apiPaths, ...tokens])).slice(0, 5)
}

function dedupeMatches<T extends { projectId: string; path: string; line: number }>(items: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const item of items) {
    const key = `${item.projectId}::${item.path}::${item.line}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/**
 * A2A 任务生命周期管理器与执行器（支持流式推送、contextId 上下文记忆与分页查询）
 */
export class A2aTaskManager {
  private readonly tasks = new Map<string, A2aTask>()
  private readonly contextProjects = new Map<string, string>()
  private readonly maxTasks: number

  constructor(maxTasks = 300) {
    this.maxTasks = maxTasks
  }

  private saveTask(task: A2aTask): A2aTask {
    if (this.tasks.has(task.id)) {
      this.tasks.delete(task.id)
    }
    this.tasks.set(task.id, task)
    if (this.tasks.size > this.maxTasks) {
      const oldestKey = this.tasks.keys().next().value
      if (oldestKey) {
        this.tasks.delete(oldestKey)
      }
    }
    return task
  }

  private transition(
    task: A2aTask,
    state: A2aTaskState,
    messageText?: string,
    onEvent?: (event: A2aStreamEvent) => void,
    final = false,
  ): A2aTask {
    const statusRecord: A2aStatusRecord = {
      state,
      timestamp: new Date().toISOString(),
      ...(messageText ? { message: makeAgentMessage(messageText) } : {}),
    }
    task.status = statusRecord
    task.history.push(statusRecord)
    onEvent?.({
      kind: 'status-update',
      taskId: task.id,
      contextId: task.contextId,
      status: statusRecord,
      final,
    })
    return task
  }

  private pushArtifact(
    task: A2aTask,
    artifact: A2aArtifact,
    onEvent?: (event: A2aStreamEvent) => void,
  ): void {
    task.artifacts.push(artifact)
    onEvent?.({
      kind: 'artifact-update',
      taskId: task.id,
      contextId: task.contextId,
      artifact,
    })
  }

  getTask(taskId: string): A2aTask | undefined {
    return this.tasks.get(taskId)
  }

  listRecentTasks(opts: {
    limit?: number
    offset?: number
    state?: A2aTaskState
    contextId?: string
  } | number = 30): {
    total: number
    tasks: A2aTask[]
  } {
    const filter = typeof opts === 'number' ? { limit: opts } : opts
    const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100)
    const offset = Math.max(filter.offset ?? 0, 0)
    let all = Array.from(this.tasks.values()).reverse()
    if (filter.state) {
      all = all.filter((t) => t.status.state === filter.state)
    }
    if (filter.contextId) {
      all = all.filter((t) => t.contextId === filter.contextId)
    }
    return {
      total: all.length,
      tasks: all.slice(offset, offset + limit),
    }
  }

  cancelTask(taskId: string): A2aTask | undefined {
    const task = this.tasks.get(taskId)
    if (!task) return undefined
    if (task.status.state === 'completed' || task.status.state === 'failed') {
      return task
    }
    return this.saveTask(this.transition(task, 'canceled', '任务已按请求取消', undefined, true))
  }

  async executeSend(
    store: ProjectStore,
    params: Record<string, unknown>,
    opts?: {
      allowedProjects?: string[] | '*'
      onEvent?: (event: A2aStreamEvent) => void
    },
  ): Promise<{
    task: A2aTask
    projectId: string | null
    action: string
    ok: boolean
    errorMessage: string | null
  }> {
    const allowedProjects = opts?.allowedProjects ?? '*'
    const onEvent = opts?.onEvent

    const messageObj = (params.message ?? {}) as Record<string, unknown>
    const { rawText, dataInput } = parseIncomingParts(messageObj.parts)

    const taskId =
      typeof params.id === 'string' && params.id.trim() ? params.id.trim() : crypto.randomUUID()
    const rawContextId =
      typeof params.contextId === 'string' && params.contextId.trim()
        ? params.contextId.trim()
        : typeof messageObj.contextId === 'string' && messageObj.contextId.trim()
          ? messageObj.contextId.trim()
          : crypto.randomUUID()

    const now = new Date().toISOString()
    const initialStatus: A2aStatusRecord = {
      state: 'submitted',
      timestamp: now,
    }

    const task: A2aTask = {
      id: taskId,
      contextId: rawContextId,
      kind: 'task',
      status: initialStatus,
      history: [initialStatus],
      artifacts: [],
      metadata: {
        protocol: 'A2A',
        readOnly: true,
      },
    }

    this.transition(task, 'working', '正在检查权限并检索受管只读代码仓库...', onEvent)

    const allProjects = store.listAll()
    const a2aEnabledProjects = store.listA2aEnabled(allowedProjects)
    if (a2aEnabledProjects.length === 0) {
      const errMsg = '当前没有任何可访问且已开启 A2A 的项目，请在前端控制台开启或检查 Token 权限。'
      this.transition(task, 'failed', errMsg, onEvent, true)
      this.saveTask(task)
      return { task, projectId: null, action: dataInput.action ?? 'query', ok: false, errorMessage: errMsg }
    }

    // 解析目标项目：先在全量项目中识别（包括已关闭或离线项目），避免静默扩散到无关项目
    let candidateProject: ProjectRuntimeEntry | undefined
    let inferredFromContext = false

    if (dataInput.project) {
      const existing = store.getById(dataInput.project)
      if (!existing) {
        const errMsg = `未知项目 ID：${dataInput.project}`
        this.transition(task, 'failed', errMsg, onEvent, true)
        this.saveTask(task)
        return { task, projectId: dataInput.project, action: dataInput.action ?? 'query', ok: false, errorMessage: errMsg }
      }
      candidateProject = existing
    } else if (rawText) {
      candidateProject = inferProjectFromText(rawText, allProjects)
    }

    // 若文本和结构化字段均未指定项目，尝试延续同 contextId 上下文关联的项目
    if (!candidateProject && this.contextProjects.has(rawContextId)) {
      const prevProjId = this.contextProjects.get(rawContextId)!
      const prevProj = store.getById(prevProjId)
      if (prevProj && prevProj.status === 'ready' && prevProj.enableA2a) {
        candidateProject = prevProj
        inferredFromContext = true
      }
    }

    let targetProject: ProjectRuntimeEntry | undefined
    if (candidateProject) {
      if (candidateProject.status !== 'ready') {
        const errMsg = `项目 "${candidateProject.id}" 当前离线不可用：${candidateProject.statusError ?? '根目录不可访问'}`
        this.transition(task, 'failed', errMsg, onEvent, true)
        this.saveTask(task)
        return { task, projectId: candidateProject.id, action: dataInput.action ?? 'query', ok: false, errorMessage: errMsg }
      }
      if (!candidateProject.enableA2a) {
        const errMsg = `项目 "${candidateProject.id}" 未启用 A2A 访问权限（管理员已在控制面板关闭）。`
        this.transition(task, 'failed', errMsg, onEvent, true)
        this.saveTask(task)
        return { task, projectId: candidateProject.id, action: dataInput.action ?? 'query', ok: false, errorMessage: errMsg }
      }
      if (allowedProjects !== '*' && !allowedProjects.includes(candidateProject.id)) {
        const errMsg = `当前 Token 无权访问项目 "${candidateProject.id}"。`
        this.transition(task, 'failed', errMsg, onEvent, true)
        this.saveTask(task)
        return { task, projectId: candidateProject.id, action: dataInput.action ?? 'query', ok: false, errorMessage: errMsg }
      }
      targetProject = candidateProject
      if (!inferredFromContext) {
        this.contextProjects.set(rawContextId, targetProject.id)
      }
    }

    const action = dataInput.action ?? 'query'
    const scopedProjects = targetProject ? [targetProject] : a2aEnabledProjects

    try {
      // 1. 项目概览
      if (action === 'overview') {
        const summaries = await getProjectSummaries(scopedProjects)
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'projects-overview',
            description: '已启用 A2A 的受管代码项目概览',
            parts: [{ kind: 'data', data: { projects: summaries } }],
          },
          onEvent,
        )
        this.transition(task, 'completed', `已返回 ${summaries.length} 个已启用 A2A 的项目概览。`, onEvent, true)
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
      }

      // 2. 列出接口文档
      if (action === 'list_docs') {
        const docs = await listApiDocs(scopedProjects, {
          projectId: targetProject?.id,
          keyword: dataInput.keyword ?? dataInput.query,
          onlyLatest: dataInput.onlyLatest ?? true,
          limit: dataInput.limit ?? 50,
        })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'api-docs-list',
            parts: [{ kind: 'data', data: docs as unknown as Record<string, unknown> }],
          },
          onEvent,
        )
        this.transition(task, 'completed', `共匹配到 ${docs.totalMatched} 份接口文档。`, onEvent, true)
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
      }

      // 3. 读取接口文档（支持大纲、章节与分页）
      if (action === 'read_doc') {
        if (!targetProject || !dataInput.path) {
          const msg = '读取文档需要提供明确的项目 ID（project）和文档路径（path）。'
          this.transition(task, 'input-required', msg, onEvent, true)
          this.saveTask(task)
          return { task, projectId: targetProject?.id ?? null, action, ok: false, errorMessage: msg }
        }
        const doc = await readApiDoc(targetProject, dataInput.path, {
          startLine: dataInput.startLine ?? 1,
          maxLines: dataInput.maxLines ?? 250,
          outlineOnly: dataInput.outlineOnly,
          section: dataInput.section,
        })
        const docParts: A2aPart[] = []
        if ('content' in doc) {
          docParts.push({ kind: 'text', text: doc.content })
        }
        docParts.push({ kind: 'data', data: doc as unknown as Record<string, unknown> })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'api-doc-content',
            parts: docParts,
          },
          onEvent,
        )
        const msg =
          doc.mode === 'outline'
            ? `已提取文档大纲（共 ${doc.sectionCount} 个章节/路径）：${doc.path}`
            : doc.warning
              ? `已读取文档（${doc.warning}）`
              : `已读取最新文档：${doc.path}`
        this.transition(task, 'completed', msg, onEvent, true)
        this.saveTask(task)
        return { task, projectId: targetProject.id, action, ok: true, errorMessage: null }
      }

      // 4. 读取或列出代码（补齐 directory、language 与 limit）
      if (action === 'read_code') {
        if (!targetProject) {
          const msg = '读取或列举代码需要提供项目 ID（project）。'
          this.transition(task, 'input-required', msg, onEvent, true)
          this.saveTask(task)
          return { task, projectId: null, action, ok: false, errorMessage: msg }
        }
        const codeRes = await readCode(targetProject, {
          path: dataInput.path,
          directory: dataInput.directory,
          language: dataInput.language,
          startLine: dataInput.startLine ?? 1,
          maxLines: dataInput.maxLines ?? 250,
          limit: dataInput.limit ?? 150,
        })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'code-file-content',
            parts: [
              ...(codeRes.mode === 'read' ? [{ kind: 'text' as const, text: codeRes.content }] : []),
              { kind: 'data', data: codeRes as unknown as Record<string, unknown> },
            ],
          },
          onEvent,
        )
        this.transition(
          task,
          'completed',
          codeRes.mode === 'read'
            ? `已读取代码文件：${codeRes.path}`
            : `已列出 ${codeRes.totalFiles} 个允许读取的源码文件`,
          onEvent,
          true,
        )
        this.saveTask(task)
        return { task, projectId: targetProject.id, action, ok: true, errorMessage: null }
      }

      // 5. 文档智能搜索
      if (action === 'search_docs') {
        const q = (dataInput.query ?? rawText).trim()
        if (!q) {
          const msg = '请提供搜索关键字（query）。'
          this.transition(task, 'input-required', msg, onEvent, true)
          this.saveTask(task)
          return { task, projectId: targetProject?.id ?? null, action, ok: false, errorMessage: msg }
        }
        const res = await searchApiDocs(scopedProjects, {
          projectId: targetProject?.id,
          query: q,
          onlyLatest: dataInput.onlyLatest ?? true,
          maxMatches: dataInput.limit ?? 25,
          regex: dataInput.regex,
          matchMode: dataInput.matchMode,
          contextLines: dataInput.contextLines,
        })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'api-docs-search',
            parts: [{ kind: 'data', data: res as unknown as Record<string, unknown> }],
          },
          onEvent,
        )
        this.transition(task, 'completed', `文档检索 "${q}" 命中 ${res.matchCount} 条结果。`, onEvent, true)
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
      }

      // 6. 代码智能搜索
      if (action === 'search_code') {
        const q = (dataInput.query ?? rawText).trim()
        if (!q) {
          const msg = '请提供代码检索关键字（query）。'
          this.transition(task, 'input-required', msg, onEvent, true)
          this.saveTask(task)
          return { task, projectId: targetProject?.id ?? null, action, ok: false, errorMessage: msg }
        }
        const res = await searchCode(scopedProjects, {
          projectId: targetProject?.id,
          query: q,
          scope: dataInput.scope ?? 'all',
          language: dataInput.language,
          maxMatches: dataInput.limit ?? 30,
          regex: dataInput.regex,
          matchMode: dataInput.matchMode,
          contextLines: dataInput.contextLines,
        })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'code-search-result',
            parts: [{ kind: 'data', data: res as unknown as Record<string, unknown> }],
          },
          onEvent,
        )
        this.transition(task, 'completed', `代码检索 "${q}" 命中 ${res.matchCount} 条结果。`, onEvent, true)
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
      }

      // 7. 一站式 AST 接口契约聚合
      if (action === 'inspect_endpoint') {
        const ep = (dataInput.endpoint ?? dataInput.query ?? rawText).trim()
        if (!ep) {
          const msg = '请提供要聚合查询的接口路径或关键字（endpoint）。'
          this.transition(task, 'input-required', msg, onEvent, true)
          this.saveTask(task)
          return { task, projectId: targetProject?.id ?? null, action, ok: false, errorMessage: msg }
        }
        const res = await inspectEndpoint(scopedProjects, {
          endpoint: ep,
          projectId: targetProject?.id,
        })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'endpoint-inspection',
            parts: [{ kind: 'data', data: res as unknown as Record<string, unknown> }],
          },
          onEvent,
        )
        this.transition(
          task,
          'completed',
          `已聚合接口 "${ep}"：文档章节 ${res.docSections.length} 个、代码块 ${res.codeBlocks.length} 段、模型/类型定义 ${res.typeDefinitions.length} 个。`,
          onEvent,
          true,
        )
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
      }

      // 8. Git 近期变更感知
      if (action === 'recent_changes') {
        const res = await getRecentChanges(scopedProjects, {
          projectId: targetProject?.id,
          limit: dataInput.limit ?? 10,
          since: dataInput.since,
          includeDiff: dataInput.includeDiff ?? false,
        })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'recent-changes',
            parts: [{ kind: 'data', data: res as unknown as Record<string, unknown> }],
          },
          onEvent,
        )
        this.transition(task, 'completed', `已返回 ${res.projects.length} 个项目的近期接口与代码变更记录。`, onEvent, true)
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
      }

      // 9. 接口清单与契约漂移检测
      if (action === 'list_endpoints') {
        const res = await listAndCheckEndpoints(scopedProjects, {
          projectId: targetProject?.id,
          keyword: dataInput.keyword ?? dataInput.query,
          checkDrift: dataInput.checkDrift ?? false,
          limit: dataInput.limit ?? 150,
        })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'repo-endpoints',
            parts: [{ kind: 'data', data: res as unknown as Record<string, unknown> }],
          },
          onEvent,
        )
        this.transition(
          task,
          'completed',
          `共提取 ${res.totalEndpoints} 个接口端点${res.drift ? `（代码独有 ${res.drift.onlyInCode.length}，文档独有 ${res.drift.onlyInDocs.length}）` : ''}。`,
          onEvent,
          true,
        )
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
      }

      // 10. AST 源码文件符号大纲
      if (action === 'file_outline') {
        if (!targetProject || !dataInput.path) {
          const msg = '提取文件大纲需要提供明确的项目 ID（project）与源码路径（path）。'
          this.transition(task, 'input-required', msg, onEvent, true)
          this.saveTask(task)
          return { task, projectId: targetProject?.id ?? null, action, ok: false, errorMessage: msg }
        }
        const outline = await getCodeFileOutline(targetProject, dataInput.path)
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'file-outline',
            parts: [{ kind: 'data', data: outline as unknown as Record<string, unknown> }],
          },
          onEvent,
        )
        this.transition(
          task,
          'completed',
          `已提取文件 ${outline.path}（${outline.language} / ${outline.parserEngine}）的 ${outline.symbolCount} 个符号。`,
          onEvent,
          true,
        )
        this.saveTask(task)
        return { task, projectId: targetProject.id, action, ok: true, errorMessage: null }
      }

      // 11. 跨语言 AST 符号定义查找
      if (action === 'find_symbol') {
        const symQuery = (dataInput.symbol ?? dataInput.query ?? rawText).trim()
        if (!symQuery) {
          const msg = '请提供要查找的符号名称（symbol）。'
          this.transition(task, 'input-required', msg, onEvent, true)
          this.saveTask(task)
          return { task, projectId: targetProject?.id ?? null, action, ok: false, errorMessage: msg }
        }
        const res = await findCodeSymbols(scopedProjects, {
          symbol: symQuery,
          projectId: targetProject?.id,
          kind: dataInput.kind,
          language: dataInput.language,
          exact: dataInput.exact,
          limit: dataInput.limit ?? 30,
        })
        this.pushArtifact(
          task,
          {
            artifactId: crypto.randomUUID(),
            name: 'symbol-definitions',
            parts: [{ kind: 'data', data: res as unknown as Record<string, unknown> }],
          },
          onEvent,
        )
        this.transition(
          task,
          'completed',
          `符号查找 "${symQuery}" 命中 ${res.totalMatched} 条 AST 定义。`,
          onEvent,
          true,
        )
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
      }

      // 12. 综合自然语言 / query 模式
      const queryText = (dataInput.query ?? rawText).trim()
      if (!queryText) {
        const msg =
          '请描述要查询的接口模块、URL 路径、符号或关键字（例如：“查询 demo-shop 支付最新接口”）。'
        this.transition(task, 'input-required', msg, onEvent, true)
        this.saveTask(task)
        return { task, projectId: targetProject?.id ?? null, action, ok: false, errorMessage: msg }
      }

      const terms = extractSearchTerms(queryText, allProjects)
      const effectiveTerms = terms.length > 0 ? terms : [queryText]

      const [docListsPerTerm, docMatchesPerTerm, codeMatchesPerTerm] = await Promise.all([
        Promise.all(
          effectiveTerms.map((term) =>
            listApiDocs(scopedProjects, {
              projectId: targetProject?.id,
              keyword: term,
              onlyLatest: true,
              limit: 8,
            }),
          ),
        ),
        Promise.all(
          effectiveTerms.map((term) =>
            searchApiDocs(scopedProjects, {
              projectId: targetProject?.id,
              query: term,
              onlyLatest: true,
              maxMatches: 12,
              contextLines: 1,
            }),
          ),
        ),
        Promise.all(
          effectiveTerms.map((term) =>
            searchCode(scopedProjects, {
              projectId: targetProject?.id,
              query: term,
              scope: dataInput.scope ?? 'all',
              language: dataInput.language,
              maxMatches: 15,
            }),
          ),
        ),
      ])

      const docItemsSeen = new Set<string>()
      const latestDocs = docListsPerTerm
        .flatMap((r) => r.items)
        .filter((item) => {
          const key = `${item.projectId}::${item.relativePath}`
          if (docItemsSeen.has(key)) return false
          docItemsSeen.add(key)
          return true
        })

      const docContentMatches = dedupeMatches(docMatchesPerTerm.flatMap((r) => r.matches))
      const codeMatches = dedupeMatches(codeMatchesPerTerm.flatMap((r) => r.matches))

      const summaryLines: string[] = [
        `### A2A 代码协查结果（范围：${targetProject ? targetProject.id : scopedProjects.map((p) => p.id).join(', ')}）`,
        `- 提取检索词：${effectiveTerms.join('、')}`,
        `- 匹配最新接口文档：${latestDocs.length} 份`,
        `- 命中文档片段：${docContentMatches.length} 条`,
        `- 命中源码片段：${codeMatches.length} 条`,
      ]

      if (latestDocs.length > 0) {
        summaryLines.push('', '**相关最新文档：**')
        for (const item of latestDocs.slice(0, 8)) {
          summaryLines.push(
            `- [${item.projectId}] \`${item.relativePath}\`${item.versionText ? ` (v${item.versionText})` : ''}`,
          )
        }
      }

      if (codeMatches.length > 0) {
        summaryLines.push('', '**相关源码命中：**')
        for (const m of codeMatches.slice(0, 10)) {
          summaryLines.push(`- [${m.projectId}] \`${m.path}#L${m.line}\`: \`${m.snippet}\``)
        }
      }

      const summaryText = summaryLines.join('\n')
      this.pushArtifact(
        task,
        {
          artifactId: crypto.randomUUID(),
          name: 'code-query-result',
          description: '最新版接口文档与多语言源码综合检索结果',
          parts: [
            { kind: 'text', text: summaryText },
            {
              kind: 'data',
              data: {
                terms: effectiveTerms,
                latestDocs: latestDocs.slice(0, 16),
                docContentMatches: docContentMatches.slice(0, 20),
                codeMatches: codeMatches.slice(0, 25),
              },
            },
          ],
        },
        onEvent,
      )

      this.transition(task, 'completed', summaryText, onEvent, true)
      this.saveTask(task)
      return { task, projectId: targetProject?.id ?? null, action, ok: true, errorMessage: null }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.transition(task, 'failed', `A2A 执行失败：${msg}`, onEvent, true)
      this.saveTask(task)
      return { task, projectId: targetProject?.id ?? null, action, ok: false, errorMessage: msg }
    }
  }
}

/**
 * 处理 A2A JSON-RPC 2.0 请求
 */
export async function handleA2aJsonRpc(
  manager: A2aTaskManager,
  store: ProjectStore,
  body: unknown,
  opts?: {
    allowedProjects?: string[] | '*'
    onEvent?: (event: A2aStreamEvent) => void
  },
): Promise<{
  statusCode: number
  payload: Record<string, unknown>
  action: string
  projectId: string | null
  ok: boolean
  errorMessage: string | null
  isStreamMethod: boolean
}> {
  if (!body || typeof body !== 'object') {
    return {
      statusCode: 400,
      payload: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: '无效的 JSON-RPC 请求体' },
      },
      action: 'invalid',
      projectId: null,
      ok: false,
      errorMessage: '无效的 JSON-RPC 请求体',
      isStreamMethod: false,
    }
  }

  const req = body as {
    jsonrpc?: unknown
    id?: string | number | null
    method?: unknown
    params?: Record<string, unknown>
  }
  const rpcId = req.id ?? null
  if (req.jsonrpc !== '2.0') {
    return {
      statusCode: 400,
      payload: {
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32600, message: '无效请求：jsonrpc 字段必须为 "2.0"' },
      },
      action: 'invalid-version',
      projectId: null,
      ok: false,
      errorMessage: 'jsonrpc 字段必须为 2.0',
      isStreamMethod: false,
    }
  }

  const method = typeof req.method === 'string' ? req.method : ''
  const params = req.params && typeof req.params === 'object' ? req.params : {}

  if (
    method === 'message/send' ||
    method === 'tasks/send' ||
    method === 'message/stream' ||
    method === 'tasks/sendSubscribe'
  ) {
    const isStreamMethod = method === 'message/stream' || method === 'tasks/sendSubscribe'
    const result = await manager.executeSend(store, params, {
      allowedProjects: opts?.allowedProjects,
      onEvent: isStreamMethod ? opts?.onEvent : undefined,
    })
    return {
      statusCode: 200,
      payload: {
        jsonrpc: '2.0',
        id: rpcId,
        result: result.task,
      },
      action: `${method}:${result.action}`,
      projectId: result.projectId,
      ok: result.ok,
      errorMessage: result.errorMessage,
      isStreamMethod,
    }
  }

  if (method === 'tasks/get') {
    const taskId = typeof params.id === 'string' ? params.id : ''
    const task = manager.getTask(taskId)
    if (!task) {
      return {
        statusCode: 200,
        payload: {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32001, message: `未找到任务：${taskId}` },
        },
        action: 'tasks/get',
        projectId: null,
        ok: false,
        errorMessage: `未找到任务：${taskId}`,
        isStreamMethod: false,
      }
    }
    return {
      statusCode: 200,
      payload: { jsonrpc: '2.0', id: rpcId, result: task },
      action: 'tasks/get',
      projectId: null,
      ok: true,
      errorMessage: null,
      isStreamMethod: false,
    }
  }

  if (method === 'tasks/cancel') {
    const taskId = typeof params.id === 'string' ? params.id : ''
    const task = manager.cancelTask(taskId)
    if (!task) {
      return {
        statusCode: 200,
        payload: {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32001, message: `未找到任务：${taskId}` },
        },
        action: 'tasks/cancel',
        projectId: null,
        ok: false,
        errorMessage: `未找到任务：${taskId}`,
        isStreamMethod: false,
      }
    }
    return {
      statusCode: 200,
      payload: { jsonrpc: '2.0', id: rpcId, result: task },
      action: 'tasks/cancel',
      projectId: null,
      ok: true,
      errorMessage: null,
      isStreamMethod: false,
    }
  }

  if (method === 'tasks/list') {
    const limit = typeof params.limit === 'number' ? params.limit : 30
    const offset = typeof params.offset === 'number' ? params.offset : 0
    const state = typeof params.state === 'string' ? (params.state as A2aTaskState) : undefined
    const contextId = typeof params.contextId === 'string' ? params.contextId : undefined
    const listed = manager.listRecentTasks({ limit, offset, state, contextId })
    return {
      statusCode: 200,
      payload: {
        jsonrpc: '2.0',
        id: rpcId,
        result: listed,
      },
      action: 'tasks/list',
      projectId: null,
      ok: true,
      errorMessage: null,
      isStreamMethod: false,
    }
  }

  return {
    statusCode: 200,
    payload: {
      jsonrpc: '2.0',
      id: rpcId,
      error: {
        code: -32601,
        message: `不支持的 A2A 方法：${method}（支持 message/send, message/stream, tasks/send, tasks/sendSubscribe, tasks/get, tasks/cancel, tasks/list）`,
      },
    },
    action: method || 'unknown',
    projectId: null,
    ok: false,
    errorMessage: `不支持的 A2A 方法：${method}`,
    isStreamMethod: false,
  }
}

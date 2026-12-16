import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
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
} from './scanner.js'
import type { ProjectStore } from './store.js'

export interface McpToolExecutionOutcome {
  tool: string
  projectId: string | null
  ok: boolean
  errorMessage: string | null
  paramsSummary: string
}

export interface CreateMcpServerOptions {
  allowedProjects?: string[] | '*'
  onToolResult?: (outcome: McpToolExecutionOutcome) => void
}

function formatJsonResult(data: Record<string, unknown>) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
    structuredContent: data,
  }
}

function formatToolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err)
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: `错误：${message}`,
      },
    ],
  }
}

function findMcpEnabledProjectOrThrow(
  store: ProjectStore,
  projectId: string,
  allowedProjects: string[] | '*',
): ProjectRuntimeEntry {
  const proj = store.getById(projectId)
  if (!proj) {
    const validIds = store
      .listMcpEnabled(allowedProjects)
      .map((p) => p.id)
      .join(', ')
    throw new Error(`未知项目 "${projectId}"，当前可访问的 MCP 项目 ID：${validIds || '（无）'}`)
  }
  if (proj.status !== 'ready') {
    throw new Error(`项目 "${projectId}" 当前离线不可用：${proj.statusError ?? '根目录不可访问'}`)
  }
  if (!proj.enableMcp) {
    throw new Error(`项目 "${projectId}" 未启用 MCP 访问（已在 Web 控制面板关闭）`)
  }
  if (allowedProjects !== '*' && !allowedProjects.includes(proj.id)) {
    throw new Error(`当前 Token 无权访问项目 "${projectId}"`)
  }
  return proj
}

function resolveTemplateVar(value: string | string[] | undefined): string {
  if (!value) return ''
  const raw = Array.isArray(value) ? value.join('/') : value
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
} as const

/**
 * 创建并注册 11 个全语言通用只读协作工具、5 个 MCP Resources 与 3 个 Prompts
 */
export function createCodeRelayMcpServer(
  store: ProjectStore,
  options: CreateMcpServerOptions = {},
): McpServer {
  const allowedProjects = options.allowedProjects ?? '*'
  const reportOutcome = options.onToolResult

  const server = new McpServer({
    name: 'code-relay',
    version: '2.0.0',
  })

  const runTool = async (
    tool: string,
    projectId: string | null,
    paramsSummary: string,
    fn: () => Promise<Record<string, unknown>>,
  ) => {
    try {
      const data = await fn()
      reportOutcome?.({
        tool,
        projectId,
        ok: true,
        errorMessage: null,
        paramsSummary,
      })
      return formatJsonResult(data)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      reportOutcome?.({
        tool,
        projectId,
        ok: false,
        errorMessage: message,
        paramsSummary,
      })
      return formatToolError(err)
    }
  }

  // 1. 列出受管项目
  server.registerTool(
    'list_projects',
    {
      title: '列出受管代码项目',
      description:
        '列出当前凭证可访问且已启用 MCP 的多语言代码项目、技术栈、语言分布、白名单目录、Git 分支与最新提交摘要。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {},
    },
    async () =>
      runTool('list_projects', null, 'list', async () => {
        const summaries = await getProjectSummaries(store.listMcpEnabled(allowedProjects))
        return { projects: summaries }
      }),
  )

  // 2. 列出接口文档（自动识别最新版）
  server.registerTool(
    'list_api_docs',
    {
      title: '列出接口与技术文档（自动识别最新版）',
      description:
        '列出已启用 MCP 的受管仓库文档清单，按版本号/日期/修改时间自动识别最新版，默认过滤历史旧版与重复副本。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        project: z.string().optional().describe('可选项目 ID（先调 list_projects 获取）'),
        keyword: z.string().optional().describe('按路径或文件名关键字过滤（支持空格分隔多词 AND）'),
        onlyLatest: z.boolean().optional().default(true).describe('是否只返回同模块最新版本（默认 true）'),
        limit: z.number().int().min(1).max(300).optional().default(100).describe('最大返回条数'),
      },
    },
    async (args) =>
      runTool(
        'list_api_docs',
        args.project ?? null,
        `keyword=${args.keyword ?? ''} onlyLatest=${args.onlyLatest}`,
        async () => {
          const projects = args.project
            ? [findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)]
            : store.listMcpEnabled(allowedProjects)
          return await listApiDocs(projects, {
            projectId: args.project,
            keyword: args.keyword,
            onlyLatest: args.onlyLatest,
            limit: args.limit,
          })
        },
      ),
  )

  // 3. 读取接口文档（支持大纲与章节切片、流式大文件分页）
  server.registerTool(
    'read_api_doc',
    {
      title: '读取接口或技术文档',
      description:
        '只读读取白名单文档，支持按行分页、仅看目录大纲（outlineOnly）或按标题/OpenAPI 路径切片（section），支持最大 10MB OpenAPI 文件流式读取。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        project: z.string().describe('项目 ID'),
        path: z.string().describe('相对项目根目录的文档路径'),
        startLine: z.number().int().min(1).optional().default(1).describe('起始行号（从 1 开始）'),
        maxLines: z.number().int().min(1).max(500).optional().default(250).describe('最多返回行数（上限 500）'),
        outlineOnly: z.boolean().optional().default(false).describe('为 true 时仅返回文档标题或 OpenAPI 路径大纲'),
        section: z.string().optional().describe('按标题名称或 OpenAPI 路径精准切片读取（如 /api/order/create）'),
      },
    },
    async (args) =>
      runTool(
        'read_api_doc',
        args.project,
        `path=${args.path}${args.outlineOnly ? ' outlineOnly' : ''}${args.section ? ` section=${args.section}` : ''}`,
        async () => {
          const proj = findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)
          return await readApiDoc(proj, args.path, {
            startLine: args.startLine,
            maxLines: args.maxLines,
            outlineOnly: args.outlineOnly,
            section: args.section,
          })
        },
      ),
  )

  // 4. 智能检索接口文档
  server.registerTool(
    'search_api_docs',
    {
      title: '全文检索接口与技术文档',
      description:
        '在受管项目文档中搜索接口路径、字段或关键字（支持正则、多词 AND/OR 与上下文行），默认只搜索同模块最新版文档。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        query: z.string().min(1).describe('搜索关键字或正则表达式'),
        project: z.string().optional().describe('可选项目 ID'),
        onlyLatest: z.boolean().optional().default(true).describe('是否仅搜索最新版本文档（默认 true）'),
        maxMatches: z.number().int().min(1).max(100).optional().default(30).describe('最大命中条数'),
        matchMode: z
          .enum(['substring', 'all_terms', 'any_term', 'regex'])
          .optional()
          .default('substring')
          .describe('匹配模式：substring | all_terms | any_term | regex'),
        regex: z.boolean().optional().default(false).describe('是否作为正则表达式搜索'),
        contextLines: z.number().int().min(0).max(5).optional().default(0).describe('附带前后上下文行数（0~5）'),
        filePattern: z.string().optional().describe('可选文件路径关键字过滤'),
      },
    },
    async (args) =>
      runTool(
        'search_api_docs',
        args.project ?? null,
        `query=${args.query} mode=${args.regex ? 'regex' : args.matchMode}`,
        async () => {
          const projects = args.project
            ? [findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)]
            : store.listMcpEnabled(allowedProjects)
          return await searchApiDocs(projects, {
            projectId: args.project,
            query: args.query,
            onlyLatest: args.onlyLatest,
            maxMatches: args.maxMatches,
            matchMode: args.matchMode,
            regex: args.regex,
            contextLines: args.contextLines,
            filePattern: args.filePattern,
          })
        },
      ),
  )

  // 5. 全语言智能检索代码
  server.registerTool(
    'search_code',
    {
      title: '检索全语言源码与类型定义',
      description:
        '在全语言白名单源码目录（支持 TS/JS/Go/Python/Java/Kotlin/Rust/C#/PHP/Proto 等）中检索接口 URL、符号名或逻辑，支持按 scope 与 language 过滤。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        query: z.string().min(1).describe('搜索关键字或正则表达式'),
        project: z.string().optional().describe('可选项目 ID'),
        scope: z
          .enum(['all', 'api', 'types', 'tests', 'core'])
          .optional()
          .default('all')
          .describe('检索范围：all | api | types | tests | core'),
        language: z.string().optional().describe('可选语言过滤，如 typescript | go | python | java | rust'),
        maxMatches: z.number().int().min(1).max(100).optional().default(40).describe('最大命中条数'),
        matchMode: z
          .enum(['substring', 'all_terms', 'any_term', 'regex'])
          .optional()
          .default('substring')
          .describe('匹配模式：substring | all_terms | any_term | regex'),
        regex: z.boolean().optional().default(false).describe('是否作为正则表达式搜索'),
        contextLines: z.number().int().min(0).max(5).optional().default(0).describe('附带前后上下文行数（0~5）'),
        filePattern: z.string().optional().describe('可选文件路径关键字过滤'),
      },
    },
    async (args) =>
      runTool(
        'search_code',
        args.project ?? null,
        `query=${args.query} scope=${args.scope}${args.language ? ` lang=${args.language}` : ''}`,
        async () => {
          const projects = args.project
            ? [findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)]
            : store.listMcpEnabled(allowedProjects)
          return await searchCode(projects, {
            projectId: args.project,
            query: args.query,
            scope: args.scope,
            language: args.language,
            maxMatches: args.maxMatches,
            matchMode: args.matchMode,
            regex: args.regex,
            contextLines: args.contextLines,
            filePattern: args.filePattern,
          })
        },
      ),
  )

  // 6. 读取或列出白名单代码文件
  server.registerTool(
    'read_code',
    {
      title: '读取或列出受管全语言源码',
      description:
        '传入 path 时只读读取白名单内的任意语言源码文件（支持行分页）；不传 path 时列出该项目允许读取的源码文件清单（可按 directory 与 language 过滤）。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        project: z.string().describe('项目 ID'),
        path: z.string().optional().describe('相对项目根目录的源码路径'),
        directory: z.string().optional().describe('未传 path 时，按目录前缀过滤文件列表'),
        language: z.string().optional().describe('未传 path 时，按语言过滤文件列表（如 go、python、typescript）'),
        startLine: z.number().int().min(1).optional().default(1).describe('起始行号（从 1 开始）'),
        maxLines: z.number().int().min(1).max(500).optional().default(250).describe('最多返回行数（上限 500）'),
        limit: z.number().int().min(1).max(400).optional().default(150).describe('列目录时最多返回文件数'),
      },
    },
    async (args) =>
      runTool(
        'read_code',
        args.project,
        args.path ? `path=${args.path}` : `list dir=${args.directory ?? '*'} lang=${args.language ?? '*'}`,
        async () => {
          const proj = findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)
          return await readCode(proj, {
            path: args.path,
            directory: args.directory,
            language: args.language,
            startLine: args.startLine,
            maxLines: args.maxLines,
            limit: args.limit,
          })
        },
      ),
  )

  // 7. 一站式 AST 跨语言接口契约聚合检索
  server.registerTool(
    'inspect_endpoint',
    {
      title: '一站式聚合查询接口契约与跨语言源码',
      description:
        '传入接口路径或关键字（如 /api/order/create），基于 Tree-sitter AST 一次返回「最新版接口文档章节 + API 请求/路由处理代码块 + 关联跨语言模型/类型定义（TS interface、Go struct、Python BaseModel、Java class/record 等）」。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        endpoint: z.string().min(1).describe('接口 URL 路径或业务关键字'),
        project: z.string().optional().describe('可选项目 ID'),
        maxCodeBlocks: z.number().int().min(1).max(8).optional().default(4).describe('最多返回代码块数'),
      },
    },
    async (args) =>
      runTool(
        'inspect_endpoint',
        args.project ?? null,
        `endpoint=${args.endpoint}`,
        async () => {
          const projects = args.project
            ? [findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)]
            : store.listMcpEnabled(allowedProjects)
          return await inspectEndpoint(projects, {
            endpoint: args.endpoint,
            projectId: args.project,
            maxCodeBlocks: args.maxCodeBlocks,
          })
        },
      ),
  )

  // 8. 白名单范围 Git 变更感知
  server.registerTool(
    'recent_changes',
    {
      title: '查询受管项目近期 Git 变更',
      description:
        '仅在 docsRoots 与 codeRoots 白名单范围内只读查询近期 Git 提交、工作区未提交修改与可选 diff 摘要，用于快速对齐近期跨服务联调变更。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        project: z.string().optional().describe('可选项目 ID'),
        limit: z.number().int().min(1).max(30).optional().default(10).describe('每个项目最多返回提交数'),
        since: z.string().optional().describe('可选时间起点（如 "7 days ago" 或 "2026-12-01"）'),
        includeDiff: z.boolean().optional().default(false).describe('是否附带精简 diff 摘要'),
        includeWorkingTree: z.boolean().optional().default(true).describe('是否包含工作区未提交变动'),
      },
    },
    async (args) =>
      runTool(
        'recent_changes',
        args.project ?? null,
        `limit=${args.limit} diff=${args.includeDiff}`,
        async () => {
          const projects = args.project
            ? [findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)]
            : store.listMcpEnabled(allowedProjects)
          return await getRecentChanges(projects, {
            projectId: args.project,
            limit: args.limit,
            since: args.since,
            includeDiff: args.includeDiff,
            includeWorkingTree: args.includeWorkingTree,
          })
        },
      ),
  )

  // 9. AST 驱动多语言端点提取与文档契约漂移巡检
  server.registerTool(
    'list_endpoints',
    {
      title: '提取多语言 API/RPC 端点清单与契约漂移巡检',
      description:
        '基于 AST 与多语言框架识别提取客户端请求与服务端路由（Nuxt/NestJS/Express/Gin/Echo/FastAPI/Flask/Django/Spring/Axum/Actix/ASP.NET/Laravel/gRPC）；开启 checkDrift=true 时自动比对最新文档找出漂移项。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        project: z.string().optional().describe('可选项目 ID'),
        keyword: z.string().optional().describe('按接口路径关键字过滤'),
        checkDrift: z.boolean().optional().default(false).describe('是否与最新版文档比对契约漂移'),
        limit: z.number().int().min(1).max(400).optional().default(150).describe('最大返回端点数'),
      },
    },
    async (args) =>
      runTool(
        'list_endpoints',
        args.project ?? null,
        `keyword=${args.keyword ?? ''} checkDrift=${args.checkDrift}`,
        async () => {
          const projects = args.project
            ? [findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)]
            : store.listMcpEnabled(allowedProjects)
          return await listAndCheckEndpoints(projects, {
            projectId: args.project,
            keyword: args.keyword,
            checkDrift: args.checkDrift,
            limit: args.limit,
          })
        },
      ),
  )

  // 10. 新增：AST 级文件符号大纲提取
  server.registerTool(
    'get_file_outline',
    {
      title: '提取全语言源码文件的 AST 符号大纲',
      description:
        '使用 Tree-sitter AST 提取指定源码文件中的函数、方法、类、结构体、接口、类型、枚举、RPC 等符号及精准起止行号，无需通读整文件即可定位结构。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        project: z.string().describe('项目 ID'),
        path: z.string().describe('相对项目根目录的源码路径'),
      },
    },
    async (args) =>
      runTool('get_file_outline', args.project, `path=${args.path}`, async () => {
        const proj = findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)
        return await getCodeFileOutline(proj, args.path)
      }),
  )

  // 11. 新增：AST 级跨语言符号定义查找
  server.registerTool(
    'find_symbol',
    {
      title: '跨语言 AST 符号定义查找',
      description:
        '按符号名（函数、类、结构体、接口、类型、枚举、trait、service/rpc 等）在受管全语言项目中精准检索 AST 定义位置与源码片段。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        symbol: z.string().min(1).describe('符号名称或关键字'),
        project: z.string().optional().describe('可选项目 ID'),
        kind: z
          .enum([
            'function',
            'method',
            'class',
            'struct',
            'interface',
            'type',
            'enum',
            'trait',
            'module',
            'variable',
            'service',
            'rpc',
          ])
          .optional()
          .describe('可选符号类型过滤'),
        language: z.string().optional().describe('可选语言过滤（如 go、python、typescript、java、rust）'),
        exact: z.boolean().optional().default(false).describe('是否精确匹配符号名（默认 false 为子串匹配）'),
        includeCode: z.boolean().optional().default(true).describe('是否附带定义代码块（默认 true）'),
        limit: z.number().int().min(1).max(100).optional().default(30).describe('最大返回条数'),
      },
    },
    async (args) =>
      runTool(
        'find_symbol',
        args.project ?? null,
        `symbol=${args.symbol}${args.kind ? ` kind=${args.kind}` : ''}${args.language ? ` lang=${args.language}` : ''}`,
        async () => {
          const projects = args.project
            ? [findMcpEnabledProjectOrThrow(store, args.project, allowedProjects)]
            : store.listMcpEnabled(allowedProjects)
          return await findCodeSymbols(projects, {
            symbol: args.symbol,
            projectId: args.project,
            kind: args.kind,
            language: args.language,
            exact: args.exact,
            includeCode: args.includeCode,
            limit: args.limit,
          })
        },
      ),
  )

  // --- 注册 MCP Resources (code://) ---
  server.registerResource(
    'projects-overview',
    'code://projects',
    {
      title: '受管代码项目概览',
      description: '当前可访问并启用 MCP 的多语言代码项目列表、语言分布、白名单目录与 Git 摘要',
      mimeType: 'application/json',
    },
    async (uri) => {
      const summaries = await getProjectSummaries(store.listMcpEnabled(allowedProjects))
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ projects: summaries }, null, 2),
          },
        ],
      }
    },
  )

  server.registerResource(
    'project-docs-index',
    new ResourceTemplate('code://projects/{project}/docs', {
      list: async () => {
        const projects = store.listMcpEnabled(allowedProjects)
        return {
          resources: projects.map((p) => ({
            uri: `code://projects/${encodeURIComponent(p.id)}/docs`,
            name: `${p.name} 最新接口文档清单`,
            description: `${p.id} 的最新版接口与技术文档索引`,
            mimeType: 'application/json',
          })),
        }
      },
    }),
    {
      title: '项目最新版接口文档清单',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const projectId = resolveTemplateVar(variables.project)
      const proj = findMcpEnabledProjectOrThrow(store, projectId, allowedProjects)
      const docs = await listApiDocs([proj], { projectId: proj.id, onlyLatest: true, limit: 200 })
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(docs, null, 2),
          },
        ],
      }
    },
  )

  server.registerResource(
    'project-doc-file',
    new ResourceTemplate('code://projects/{project}/doc/{+path}', {
      list: undefined,
    }),
    {
      title: '读取受管项目文档文件',
      mimeType: 'text/plain',
    },
    async (uri, variables) => {
      const projectId = resolveTemplateVar(variables.project)
      const relPath = resolveTemplateVar(variables.path)
      const proj = findMcpEnabledProjectOrThrow(store, projectId, allowedProjects)
      const doc = await readApiDoc(proj, relPath, { startLine: 1, maxLines: 500 })
      const text = 'content' in doc ? doc.content : JSON.stringify(doc, null, 2)
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/plain',
            text,
          },
        ],
      }
    },
  )

  server.registerResource(
    'project-code-file',
    new ResourceTemplate('code://projects/{project}/code/{+path}', {
      list: undefined,
    }),
    {
      title: '读取受管项目全语言源码文件',
      mimeType: 'text/plain',
    },
    async (uri, variables) => {
      const projectId = resolveTemplateVar(variables.project)
      const relPath = resolveTemplateVar(variables.path)
      const proj = findMcpEnabledProjectOrThrow(store, projectId, allowedProjects)
      const code = await readCode(proj, { path: relPath, startLine: 1, maxLines: 500 })
      const text = code.mode === 'read' ? code.content : JSON.stringify(code, null, 2)
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/plain',
            text,
          },
        ],
      }
    },
  )

  server.registerResource(
    'project-code-outline',
    new ResourceTemplate('code://projects/{project}/outline/{+path}', {
      list: undefined,
    }),
    {
      title: '读取受管源码文件的 AST 符号大纲',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const projectId = resolveTemplateVar(variables.project)
      const relPath = resolveTemplateVar(variables.path)
      const proj = findMcpEnabledProjectOrThrow(store, projectId, allowedProjects)
      const outline = await getCodeFileOutline(proj, relPath)
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(outline, null, 2),
          },
        ],
      }
    },
  )

  // --- 注册 MCP Prompts ---
  server.registerPrompt(
    'contract_review',
    {
      title: '跨端单接口契约核对指南',
      description: '引导 AI 按「最新文档 → 路由/请求代码 → 跨语言模型类型定义」三步核对接口契约一致性',
      argsSchema: {
        endpoint: z.string().describe('要核对的接口路径或关键字，例如 /api/order/create'),
        project: z.string().optional().describe('可选受管项目 ID'),
      },
    },
    async (args) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请协助核对接口 \`${args.endpoint}\`${args.project ? `（项目：${args.project}）` : ''} 的文档与源码契约一致性：`,
              '1. 先调用 `inspect_endpoint` 一次性获取最新文档章节、AST 提取的路由/请求代码块与关联模型类型定义；',
              '2. 若需要进一步查看模型或依赖符号，调用 `find_symbol` 与 `get_file_outline` 精准定位；',
              '3. 若文档较大或仅命中摘要，调用 `read_api_doc`（使用 `outlineOnly` / `section`）补全入参与响应字段，列出所有字段名、类型、必填性或 URL 差异。',
            ].join('\n'),
          },
        },
      ],
    }),
  )

  server.registerPrompt(
    'drift_audit',
    {
      title: '跨服务接口契约漂移巡检',
      description: '引导 AI 巡检近期接口文档与多语言实现代码的变更及不一致项',
      argsSchema: {
        project: z.string().optional().describe('可选受管项目 ID'),
      },
    },
    async (args) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请对${args.project ? `项目 \`${args.project}\`` : '全部受管项目'}执行一次接口契约漂移巡检：`,
              '1. 调用 `recent_changes` 查看白名单目录近期的文档与代码变更；',
              '2. 调用 `list_endpoints`（设置 `checkDrift: true`）对比代码端点提取清单与最新版接口文档；',
              '3. 汇总“仅代码存在但缺文档”、“仅文档存在但代码未实现”以及近期需跨团队对齐的接口变动。',
            ].join('\n'),
          },
        },
      ],
    }),
  )

  server.registerPrompt(
    'code_symbol_walkthrough',
    {
      title: '跨语言符号与调用结构导览',
      description: '引导 AI 利用 AST 符号大纲与符号检索快速梳理陌生仓库模块结构',
      argsSchema: {
        symbol: z.string().describe('目标模块、类、结构体、服务或函数名'),
        project: z.string().optional().describe('可选受管项目 ID'),
      },
    },
    async (args) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请基于 AST 工具梳理符号 \`${args.symbol}\`${args.project ? `（项目：${args.project}）` : ''} 的定义与周边结构：`,
              '1. 调用 `find_symbol` 定位该符号在全语言仓库中的定义文件与起止行号；',
              '2. 调用 `get_file_outline` 查看所在文件的完整类/结构体/函数符号目录；',
              '3. 按需使用 `read_code` 分页补全上下文，给出清晰的模块职责与关键依赖说明。',
            ].join('\n'),
          },
        },
      ],
    }),
  )

  return server
}

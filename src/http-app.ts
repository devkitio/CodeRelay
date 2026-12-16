import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import express, { type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { A2aTaskManager, buildAgentCard, handleA2aJsonRpc } from './a2a.js'
import { getSupportedAstLanguages } from './ast-engine.js'
import type { AppConfig } from './config.js'
import { createCodeRelayMcpServer, type McpToolExecutionOutcome } from './mcp-server.js'
import {
  clearScanCache,
  getProjectSummaries,
  inspectProjectHealth,
  setScanCacheTtlMs,
} from './scanner.js'
import {
  checkHopLimit,
  extractBearerToken,
  isLocalHostHeader,
  isLocalhostRequest,
  isSameOriginAdminRequest,
  maskToken,
  timingSafeCompareStrings,
  type ClientTokenIdentity,
} from './security.js'
import {
  AuditLogStore,
  ProjectStore,
  TokenStore,
  probeProjectDirectory,
} from './store.js'

export interface HttpAppContext {
  app: express.Express
  store: ProjectStore
  tokenStore: TokenStore
  auditLogs: AuditLogStore
  a2aManager: A2aTaskManager
}

export function getLanIPv4Addresses(): string[] {
  const interfaces = os.networkInterfaces()
  const addrs: string[] = []
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue
    for (const item of entries) {
      if (item.family === 'IPv4' && !item.internal) {
        addrs.push(item.address)
      }
    }
  }
  return addrs.sort((a, b) => {
    const score = (ip: string) =>
      ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3
    return score(a) - score(b)
  })
}

function sendJsonRpcError(
  res: Response,
  statusCode: number,
  code: number,
  message: string,
): void {
  res.status(statusCode).json({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  })
}

function resolveBaseUrl(req: Request, config: AppConfig): string {
  const hostHeader = req.get('host')
  const protocol = req.protocol || 'http'
  if (hostHeader) {
    return `${protocol}://${hostHeader}`
  }
  const lanIp = getLanIPv4Addresses()[0] ?? '127.0.0.1'
  return `http://${lanIp}:${config.port}`
}

const AddProjectBodySchema = z.object({
  id: z.string().min(2),
  name: z.string().min(1),
  root: z.string().min(1),
  stack: z.string().min(1),
  description: z.string().optional().default(''),
  docsRoots: z.array(z.string()).optional().default(['docs/api']),
  codeRoots: z.array(z.string()).min(1),
  enableMcp: z.boolean().optional().default(true),
  enableA2a: z.boolean().optional().default(true),
})

const PatchProjectBodySchema = z.object({
  name: z.string().min(1).optional(),
  root: z.string().min(1).optional(),
  stack: z.string().min(1).optional(),
  description: z.string().optional(),
  docsRoots: z.array(z.string()).optional(),
  codeRoots: z.array(z.string()).min(1).optional(),
  enableMcp: z.boolean().optional(),
  enableA2a: z.boolean().optional(),
})

const CreateTokenBodySchema = z.object({
  name: z.string().trim().min(1, 'Token 名称不能为空'),
  allowedProjects: z.union([z.literal('*'), z.array(z.string().min(1))]).optional().default('*'),
  allowMcp: z.boolean().optional().default(true),
  allowA2a: z.boolean().optional().default(true),
})

const PatchTokenBodySchema = z.object({
  name: z.string().trim().min(1).optional(),
  allowedProjects: z.union([z.literal('*'), z.array(z.string().min(1))]).optional(),
  allowMcp: z.boolean().optional(),
  allowA2a: z.boolean().optional(),
  enabled: z.boolean().optional(),
})

/**
 * 构建集成 Web 管理面板、全语言只读 MCP 与标准 A2A 的 Express 应用
 */
export function createHttpApp(
  config: AppConfig,
  deps?: {
    store?: ProjectStore
    tokenStore?: TokenStore
    auditLogs?: AuditLogStore
    a2aManager?: A2aTaskManager
  },
): HttpAppContext {
  setScanCacheTtlMs(config.scanCacheTtlMs)

  const store = deps?.store ?? new ProjectStore(config.projects, config.projectsConfigPath)
  const tokenStore = deps?.tokenStore ?? new TokenStore(config.tokensConfigPath)
  const auditLogs = deps?.auditLogs ?? new AuditLogStore(200, config.auditLogFilePath)
  const a2aManager = deps?.a2aManager ?? new A2aTaskManager()

  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '1mb' }))

  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const publicDir = path.resolve(__dirname, '..', 'public')

  // 1. 公开健康检查（不泄露磁盘路径与密钥）
  app.get('/health', (_req: Request, res: Response) => {
    const all = store.listAll()
    const unavailableCount = all.filter((p) => p.status !== 'ready').length
    const astLanguages = getSupportedAstLanguages()
    res.json({
      ok: true,
      service: 'code-relay',
      astLanguagesCount: astLanguages.length,
      astLanguages,
      totalProjects: all.length,
      readyProjects: all.length - unavailableCount,
      unavailableProjects: unavailableCount,
      mcpEnabledCount: all.filter((p) => p.enableMcp && p.status === 'ready').length,
      a2aEnabledCount: all.filter((p) => p.enableA2a && p.status === 'ready').length,
    })
  })

  // 2. A2A Agent Card 自动发现端点（按 enableA2a 动态生成，无磁盘绝对路径）
  app.get(['/.well-known/agent.json', '/.well-known/agent-card.json'], (req: Request, res: Response) => {
    const baseUrl = resolveBaseUrl(req, config)
    res.json(buildAgentCard(store, baseUrl))
  })

  // 3. 管理页面静态资源访问守卫（本机模式严格限制本机 + Host 白名单；远程模式允许加载登录弹窗 UI）
  const requireAdminPageAccess = (req: Request, res: Response, next: NextFunction) => {
    if (!config.adminAllowRemote) {
      if (
        !isLocalhostRequest(req.socket.remoteAddress, req.headers['x-forwarded-for']) ||
        !isLocalHostHeader(req.headers.host)
      ) {
        res.status(403).json({
          ok: false,
          error: '管理面板默认仅限本机（127.0.0.1 / localhost）访问，防止局域网横向改配置。',
        })
        return
      }
    }
    next()
  }

  // 管理 API 鉴权与防 CSRF / DNS Rebinding 守卫
  const requireAdminApi = (req: Request, res: Response, next: NextFunction) => {
    if (!config.adminAllowRemote) {
      if (
        !isLocalhostRequest(req.socket.remoteAddress, req.headers['x-forwarded-for']) ||
        !isLocalHostHeader(req.headers.host)
      ) {
        res.status(403).json({
          ok: false,
          error: '管理 API 默认仅限本机（127.0.0.1 / localhost）访问。',
        })
        return
      }
      const isStateChanging = req.method !== 'GET'
      if (
        isStateChanging &&
        !isSameOriginAdminRequest(req.headers.host, req.headers.origin, req.headers.referer)
      ) {
        res.status(403).json({
          ok: false,
          error: '安全策略拦截：跨站 Origin/Referer 管理请求已拒绝（CSRF 防护）。',
        })
        return
      }
      next()
      return
    }

    // 远程管理模式强制校验 ADMIN_AUTH_TOKEN（不支持无口令裸奔）
    if (!config.adminAuthToken || config.adminAuthToken.length < 12) {
      res.status(403).json({
        ok: false,
        error: '远程管理模式未配置有效 ADMIN_AUTH_TOKEN，拒绝访问。',
      })
      return
    }
    const providedAdmin = extractBearerToken(req.headers.authorization, req.headers['x-admin-token'])
    if (!providedAdmin || !timingSafeCompareStrings(providedAdmin, config.adminAuthToken)) {
      res.status(401).json({
        ok: false,
        requireAdminAuth: true,
        error: '需要有效的管理员口令（X-Admin-Token 或 Authorization Bearer）。',
      })
      return
    }
    next()
  }

  // 静态托管 Web 控制台
  app.get(['/', '/index.html', '/styles.css', '/app.js'], requireAdminPageAccess, (req: Request, res: Response, next) => {
    const fileName = req.path === '/' ? 'index.html' : req.path.replace(/^\/+/, '')
    res.sendFile(path.join(publicDir, fileName), (err) => {
      if (err) next(err)
    })
  })

  // 4. Web 管理面板 API
  app.get('/api/admin/overview', requireAdminApi, async (req: Request, res: Response) => {
    if (req.query.refresh === '1' || req.query.refresh === 'true') {
      store.revalidateAll()
      clearScanCache()
    }

    const all = store.listAll()
    const summaries = await getProjectSummaries(all)
    const summaryMap = new Map(summaries.map((s) => [s.id, s]))

    const projects = all.map((p) => {
      const s = summaryMap.get(p.id)
      return {
        ...p,
        gitBranch: s?.gitBranch ?? null,
        lastCommit: s?.lastCommit ?? null,
        totalDocFiles: s?.totalDocFiles ?? 0,
        latestDocGroups: s?.latestDocGroups ?? 0,
        totalCodeFiles: s?.totalCodeFiles ?? 0,
        languages: s?.languages ?? [],
      }
    })

    res.json({
      service: 'code-relay',
      port: config.port,
      host: config.host,
      maxMcpHops: config.maxMcpHops,
      adminAllowRemote: config.adminAllowRemote,
      lanIps: getLanIPv4Addresses(),
      astLanguages: getSupportedAstLanguages(),
      tokenPreview: maskToken(config.authToken),
      counts: {
        total: projects.length,
        ready: projects.filter((p) => p.status === 'ready').length,
        unavailable: projects.filter((p) => p.status !== 'ready').length,
        mcpEnabled: projects.filter((p) => p.enableMcp && p.status === 'ready').length,
        a2aEnabled: projects.filter((p) => p.enableA2a && p.status === 'ready').length,
        namedTokens: tokenStore.list().length,
        recentLogs: auditLogs.listRecent(200).length,
      },
      projects,
      tokens: tokenStore.list(),
    })
  })

  // 显式 POST 揭示主 Token（禁止浏览器缓存）
  app.post('/api/admin/token/reveal', requireAdminApi, (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store')
    res.json({ token: config.authToken })
  })

  app.post('/api/admin/cache/clear', requireAdminApi, (_req: Request, res: Response) => {
    store.revalidateAll()
    clearScanCache()
    res.json({ ok: true })
  })

  app.get('/api/admin/projects/:id/health', requireAdminApi, async (req: Request, res: Response) => {
    const id = String(req.params.id)
    const proj = store.getById(id)
    if (!proj) {
      res.status(404).json({ ok: false, error: `未找到项目：${id}` })
      return
    }
    const report = await inspectProjectHealth(proj)
    res.json({ ok: true, report })
  })

  app.post('/api/admin/probe-project', requireAdminApi, (req: Request, res: Response) => {
    try {
      const root = typeof req.body?.root === 'string' ? req.body.root : ''
      if (!root.trim()) {
        res.status(400).json({ ok: false, error: '请提供项目根目录路径 root' })
        return
      }
      const result = probeProjectDirectory(root)
      res.json({ ok: true, result })
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/admin/projects', requireAdminApi, (req: Request, res: Response) => {
    try {
      const parsed = AddProjectBodySchema.parse(req.body)
      const created = store.addProject(parsed)
      clearScanCache(created.id)
      res.status(201).json({ ok: true, project: created })
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.patch('/api/admin/projects/:id', requireAdminApi, (req: Request, res: Response) => {
    try {
      const id = String(req.params.id)
      const parsed = PatchProjectBodySchema.parse(req.body)
      const updated = store.updateProject(id, parsed)
      clearScanCache(id)
      res.json({ ok: true, project: updated })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message.includes('未找到项目') ? 404 : 400
      res.status(status).json({ ok: false, error: message })
    }
  })

  app.delete('/api/admin/projects/:id', requireAdminApi, (req: Request, res: Response) => {
    try {
      const id = String(req.params.id)
      const result = store.deleteProject(id)
      clearScanCache(id)
      res.json({ ok: true, ...result })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message.includes('未找到项目') ? 404 : 400
      res.status(status).json({ ok: false, error: message })
    }
  })

  // 多具名 Token 管理 API
  app.get('/api/admin/tokens', requireAdminApi, (_req: Request, res: Response) => {
    res.json({ ok: true, tokens: tokenStore.list() })
  })

  app.post('/api/admin/tokens', requireAdminApi, (req: Request, res: Response) => {
    try {
      const parsed = CreateTokenBodySchema.parse(req.body)
      const created = tokenStore.create(parsed)
      res.setHeader('Cache-Control', 'no-store')
      res.status(201).json({ ok: true, token: created.record, plainToken: created.plainToken })
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.patch('/api/admin/tokens/:id', requireAdminApi, (req: Request, res: Response) => {
    try {
      const id = String(req.params.id)
      const parsed = PatchTokenBodySchema.parse(req.body)
      const updated = tokenStore.update(id, parsed)
      res.json({ ok: true, token: updated })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message.includes('未找到 Token') ? 404 : 400
      res.status(status).json({ ok: false, error: message })
    }
  })

  app.delete('/api/admin/tokens/:id', requireAdminApi, (req: Request, res: Response) => {
    try {
      const id = String(req.params.id)
      const deleted = tokenStore.delete(id)
      res.json({ ok: true, ...deleted })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message.includes('未找到 Token') ? 404 : 400
      res.status(status).json({ ok: false, error: message })
    }
  })

  app.get('/api/admin/logs', requireAdminApi, (req: Request, res: Response) => {
    const rawProtocol = typeof req.query.protocol === 'string' ? req.query.protocol.toUpperCase() : ''
    const protocol = rawProtocol === 'MCP' || rawProtocol === 'A2A' ? rawProtocol : undefined
    const projectId =
      typeof req.query.projectId === 'string' && req.query.projectId.trim()
        ? req.query.projectId.trim()
        : undefined
    const onlyErrors = req.query.onlyErrors === '1' || req.query.onlyErrors === 'true'
    const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 60
    const limit = Number.isFinite(limitRaw) ? limitRaw : 60

    const listedTasks = a2aManager.listRecentTasks({ limit: 20 })
    res.json({
      logs: auditLogs.listRecent({ limit, protocol, projectId, onlyErrors }),
      a2aTasks: listedTasks.tasks,
    })
  })

  // 控制台 MCP 工具在线调试（走真实 InMemoryTransport + McpServer）
  app.post('/api/admin/test-mcp', requireAdminApi, async (req: Request, res: Response) => {
    const tool = typeof req.body?.tool === 'string' ? req.body.tool.trim() : ''
    const args =
      req.body?.arguments && typeof req.body.arguments === 'object'
        ? (req.body.arguments as Record<string, unknown>)
        : {}

    if (!tool) {
      res.status(400).json({ ok: false, error: '请提供要测试的 MCP 工具名称 tool' })
      return
    }

    const startedAt = Date.now()
    let toolOutcome: McpToolExecutionOutcome | null = null
    const server = createCodeRelayMcpServer(store, {
      onToolResult: (outcome) => {
        toolOutcome = outcome
      },
    })
    const client = new Client({ name: 'admin-playground', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const result = await client.callTool({ name: tool, arguments: args })
      const outcome = toolOutcome as McpToolExecutionOutcome | null
      const targetProj =
        outcome?.projectId ?? (typeof args.project === 'string' ? args.project : null)
      auditLogs.record({
        protocol: 'MCP',
        remoteIp: '127.0.0.1(控制台测试)',
        clientName: 'admin-playground',
        action: `tools/call:${tool}`,
        projectId: targetProj,
        statusCode: 200,
        ok: outcome ? outcome.ok : !result.isError,
        errorMessage: outcome?.errorMessage ?? null,
        durationMs: Date.now() - startedAt,
        summary: outcome?.paramsSummary ?? 'playground',
      })
      res.json({ ok: true, result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      auditLogs.record({
        protocol: 'MCP',
        remoteIp: '127.0.0.1(控制台测试)',
        clientName: 'admin-playground',
        action: `tools/call:${tool}`,
        projectId: typeof args.project === 'string' ? args.project : null,
        statusCode: 400,
        ok: false,
        errorMessage: msg,
        durationMs: Date.now() - startedAt,
        summary: 'playground-error',
      })
      res.status(400).json({ ok: false, error: msg })
    } finally {
      await clientTransport.close().catch(() => {})
      await serverTransport.close().catch(() => {})
      await server.close().catch(() => {})
    }
  })

  app.post('/api/admin/test-a2a', requireAdminApi, async (req: Request, res: Response) => {
    const project =
      typeof req.body?.project === 'string' && req.body.project.trim()
        ? req.body.project.trim()
        : undefined
    const action =
      typeof req.body?.action === 'string' && req.body.action.trim()
        ? req.body.action.trim()
        : undefined
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : ''
    const filePath = typeof req.body?.path === 'string' ? req.body.path.trim() : undefined
    const language = typeof req.body?.language === 'string' ? req.body.language.trim() : undefined
    const startedAt = Date.now()

    const resolvedAction = action || (query ? 'query' : 'overview')
    const rpcReq = {
      jsonrpc: '2.0',
      id: `admin-test-${Date.now()}`,
      method: 'message/send',
      params: {
        message: {
          role: 'user',
          parts: [
            ...(query ? [{ kind: 'text', text: query }] : []),
            {
              kind: 'data',
              data: {
                ...(project ? { project } : {}),
                action: resolvedAction,
                ...(query ? { query } : {}),
                ...(filePath ? { path: filePath } : {}),
                ...(language ? { language } : {}),
                ...(resolvedAction === 'inspect_endpoint' && query ? { endpoint: query } : {}),
                ...(resolvedAction === 'find_symbol' && query ? { symbol: query } : {}),
                ...(resolvedAction === 'file_outline' && !filePath && query ? { path: query } : {}),
                ...(resolvedAction === 'list_endpoints' ? { checkDrift: true } : {}),
              },
            },
          ],
        },
      },
    }

    const rpcRes = await handleA2aJsonRpc(a2aManager, store, rpcReq)
    auditLogs.record({
      protocol: 'A2A',
      remoteIp: '127.0.0.1(控制台测试)',
      clientName: 'admin-playground',
      action: rpcRes.action,
      projectId: rpcRes.projectId,
      statusCode: rpcRes.statusCode,
      ok: rpcRes.ok,
      errorMessage: rpcRes.errorMessage,
      durationMs: Date.now() - startedAt,
      summary: query || resolvedAction,
    })
    res.status(rpcRes.statusCode).json(rpcRes.payload)
  })

  // 5. /mcp 与 /a2a 共用 Bearer Token（含多具名 Token）、协议权限与级联跳数校验中间件
  const createProtocolGuard =
    (protocol: 'MCP' | 'A2A') => (req: Request, res: Response, next: NextFunction) => {
      const provided = extractBearerToken(req.headers.authorization, req.headers['x-mcp-token'])
      const identity = tokenStore.verify(provided, config.authToken)
      if (!identity) {
        sendJsonRpcError(res, 401, -32001, '未授权访问：缺少或无效的 Bearer Token')
        return
      }

      if (protocol === 'MCP' && !identity.allowMcp) {
        sendJsonRpcError(res, 403, -32003, `凭证 "${identity.name}" 未获授权访问 MCP 协议`)
        return
      }
      if (protocol === 'A2A' && !identity.allowA2a) {
        sendJsonRpcError(res, 403, -32003, `凭证 "${identity.name}" 未获授权访问 A2A 协议`)
        return
      }

      const hopCheck = checkHopLimit(req.headers, config.maxMcpHops)
      if (!hopCheck.ok) {
        sendJsonRpcError(res, 400, -32002, hopCheck.error)
        return
      }

      res.locals.hopCount = hopCheck.currentHop
      res.locals.clientIdentity = identity
      next()
    }

  // 6. MCP Streamable HTTP 端点
  app.use('/mcp', createProtocolGuard('MCP'), (req: Request, res: Response, next: NextFunction) => {
    const rpcMethod =
      typeof req.body === 'object' && req.body !== null && 'method' in req.body
        ? String((req.body as { method?: unknown }).method ?? '-')
        : '-'
    const toolName =
      typeof req.body === 'object' &&
      req.body !== null &&
      'params' in req.body &&
      typeof (req.body as { params?: Record<string, unknown> }).params?.name === 'string'
        ? String((req.body as { params: { name: string } }).params.name)
        : null
    const targetProject =
      typeof req.body === 'object' &&
      req.body !== null &&
      'params' in req.body &&
      typeof (req.body as { params?: { arguments?: { project?: unknown } } }).params?.arguments
        ?.project === 'string'
        ? String(
            (req.body as { params: { arguments: { project: string } } }).params.arguments.project,
          )
        : null

    const startedAt = Date.now()
    const identity = res.locals.clientIdentity as ClientTokenIdentity

    res.on('finish', () => {
      const durationMs = Date.now() - startedAt
      const outcome = res.locals.mcpOutcome as McpToolExecutionOutcome | undefined
      const action = toolName ? `${rpcMethod}:${toolName}` : rpcMethod
      const hop = Number(res.locals.hopCount ?? 0)
      const ok = outcome ? outcome.ok : res.statusCode < 400
      const errorMessage = outcome?.errorMessage ?? null
      console.log(
        `[mcp] ${req.method} status=${res.statusCode} ok=${ok} client=${identity.name} rpc=${action} hop=${hop} ${durationMs}ms`,
      )
      if (req.method === 'POST') {
        auditLogs.record({
          protocol: 'MCP',
          remoteIp: req.socket.remoteAddress ?? 'unknown',
          clientName: identity.name,
          action,
          projectId: outcome?.projectId ?? targetProject,
          statusCode: res.statusCode,
          ok,
          errorMessage,
          durationMs,
          summary: outcome?.paramsSummary ? `hop=${hop} · ${outcome.paramsSummary}` : `hop=${hop}`,
        })
      }
    })

    next()
  })

  app.post('/mcp', async (req: Request, res: Response) => {
    const identity = res.locals.clientIdentity as ClientTokenIdentity
    const server = createCodeRelayMcpServer(store, {
      allowedProjects: identity.allowedProjects,
      onToolResult: (outcome) => {
        res.locals.mcpOutcome = outcome
      },
    })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    })

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      void transport.close().catch(() => {})
      void server.close().catch(() => {})
    }

    res.on('close', cleanup)

    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    } catch (err) {
      console.error('[mcp] 请求处理异常:', err instanceof Error ? err.message : String(err))
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, 'MCP 服务内部处理失败')
      }
      cleanup()
    }
  })

  app.get('/mcp', (_req: Request, res: Response) => {
    sendJsonRpcError(res, 405, -32000, '当前服务运行在无状态模式，不支持 GET /mcp SSE 订阅')
  })

  app.delete('/mcp', (_req: Request, res: Response) => {
    sendJsonRpcError(res, 405, -32000, '当前服务运行在无状态模式，无需 DELETE /mcp 会话销毁')
  })

  // 7. A2A JSON-RPC 2.0 端点（支持同步 JSON 与 SSE 流式响应）
  app.post('/a2a', createProtocolGuard('A2A'), async (req: Request, res: Response) => {
    const startedAt = Date.now()
    const identity = res.locals.clientIdentity as ClientTokenIdentity
    const hop = Number(res.locals.hopCount ?? 0)
    const rawMethod =
      req.body && typeof req.body === 'object' && typeof (req.body as { method?: unknown }).method === 'string'
        ? (req.body as { method: string }).method
        : ''
    const isStreamRequest = rawMethod === 'message/stream' || rawMethod === 'tasks/sendSubscribe'
    const rpcId =
      req.body && typeof req.body === 'object' && 'id' in req.body
        ? ((req.body as { id?: string | number | null }).id ?? null)
        : null

    try {
      if (isStreamRequest) {
        res.status(200)
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache, no-transform')
        res.setHeader('Connection', 'keep-alive')
        res.flushHeaders?.()

        const result = await handleA2aJsonRpc(a2aManager, store, req.body, {
          allowedProjects: identity.allowedProjects,
          onEvent: (event) => {
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rpcId, result: event })}\n\n`)
            }
          },
        })
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(result.payload)}\n\n`)
          res.end()
        }

        const durationMs = Date.now() - startedAt
        auditLogs.record({
          protocol: 'A2A',
          remoteIp: req.socket.remoteAddress ?? 'unknown',
          clientName: identity.name,
          action: result.action,
          projectId: result.projectId,
          statusCode: result.statusCode,
          ok: result.ok,
          errorMessage: result.errorMessage,
          durationMs,
          summary: `hop=${hop} · stream`,
        })
        return
      }

      const result = await handleA2aJsonRpc(a2aManager, store, req.body, {
        allowedProjects: identity.allowedProjects,
      })
      const durationMs = Date.now() - startedAt
      console.log(
        `[a2a] POST status=${result.statusCode} ok=${result.ok} client=${identity.name} action=${result.action} project=${result.projectId ?? '*'} hop=${hop} ${durationMs}ms`,
      )
      auditLogs.record({
        protocol: 'A2A',
        remoteIp: req.socket.remoteAddress ?? 'unknown',
        clientName: identity.name,
        action: result.action,
        projectId: result.projectId,
        statusCode: result.statusCode,
        ok: result.ok,
        errorMessage: result.errorMessage,
        durationMs,
        summary: `hop=${hop}`,
      })
      res.status(result.statusCode).json(result.payload)
    } catch (err) {
      console.error('[a2a] 请求处理异常:', err instanceof Error ? err.message : String(err))
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, 'A2A 服务内部处理失败')
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })

  // 兜底 JSON 解析错误处理
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : '请求异常'
    if (!res.headersSent) {
      sendJsonRpcError(res, 400, -32700, `请求格式错误：${message}`)
    }
  })

  return { app, store, tokenStore, auditLogs, a2aManager }
}

import type http from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpApp } from '../src/http-app.js'
import { AuditLogStore } from '../src/store.js'
import { createTestWorkspaceFixture, type TestWorkspaceFixture } from './fixtures.js'

describe('CodeRelay HTTP 与 MCP 协议全语言端到端测试', () => {
  let fixture: TestWorkspaceFixture
  let server: http.Server
  let baseUrl = ''
  let auditLogs: AuditLogStore

  beforeAll(async () => {
    fixture = createTestWorkspaceFixture({ includeMissingProject: true })
    const ctx = createHttpApp(fixture.config)
    auditLogs = ctx.auditLogs

    await new Promise<void>((resolve) => {
      server = ctx.app.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`
        }
        resolve()
      })
    })
  })

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    fixture.cleanup()
  })

  it('健康检查返回服务名与 AST 语言能力且不泄露本地路径与密钥', async () => {
    const res = await fetch(`${baseUrl}/health`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.service).toBe('code-relay')
    expect(Number(body.astLanguagesCount)).toBeGreaterThan(10)
    expect(body.totalProjects).toBe(5)
    expect(body.readyProjects).toBe(4)
    expect(body.unavailableProjects).toBe(1)
    expect(body.mcpEnabledCount).toBe(4)
    expect(JSON.stringify(body)).not.toContain(fixture.rootDir)
    expect(JSON.stringify(body)).not.toContain(fixture.authToken)
  })

  it('未鉴权请求返回 401，级联跳数超限返回 400', async () => {
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(unauth.status).toBe(401)

    const hopExceeded = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fixture.authToken}`,
        'x-mcp-hop': '2',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(hopExceeded.status).toBe(400)
  })

  it('能完成官方 SDK 握手并调用 11 个全语言只读工具、Resources 与 Prompts', async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${fixture.authToken}`,
        },
      },
    })
    const client = new Client({ name: 'test-collab-client', version: '2.0.0' })
    await client.connect(transport)

    try {
      const toolsRes = await client.listTools()
      const toolNames = toolsRes.tools.map((t) => t.name)
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'list_projects',
          'list_api_docs',
          'read_api_doc',
          'search_api_docs',
          'search_code',
          'read_code',
          'inspect_endpoint',
          'recent_changes',
          'list_endpoints',
          'get_file_outline',
          'find_symbol',
        ]),
      )

      // 1. 列出就绪项目与语言分布
      const projectsRes = await client.callTool({ name: 'list_projects', arguments: {} })
      const projectsPayload = projectsRes.structuredContent as {
        projects: Array<{ id: string; languages: Array<{ language: string }> }>
      }
      expect(projectsPayload.projects.map((p) => p.id)).toEqual([
        'demo-shop',
        'demo-admin',
        'demo-go-service',
        'demo-py-service',
      ])
      expect(
        projectsPayload.projects
          .find((p) => p.id === 'demo-go-service')
          ?.languages.some((l) => l.language === 'go'),
      ).toBe(true)

      // 2. 文档版本识别与内容脱敏
      const docsRes = await client.callTool({
        name: 'list_api_docs',
        arguments: { project: 'demo-shop', onlyLatest: true },
      })
      const docPaths = (docsRes.structuredContent as { items: Array<{ relativePath: string }> }).items.map(
        (d) => d.relativePath,
      )
      expect(docPaths).toContain('docs/api/支付/支付_v2.3.0.md')
      expect(docPaths).not.toContain('docs/api/支付/支付_v1.2.0.md')

      const redactedDoc = await client.callTool({
        name: 'read_api_doc',
        arguments: { project: 'demo-shop', path: 'docs/api/订单/order.md' },
      })
      const redactedText = (redactedDoc.structuredContent as { content: string }).content
      expect(redactedText).not.toContain('sk-1234567890abcdefghijklmnop')
      expect(redactedText).toContain('[REDACTED]')

      // 3. 大于 512KB OpenAPI 流式大纲与切片
      const outlineRes = await client.callTool({
        name: 'read_api_doc',
        arguments: {
          project: 'demo-shop',
          path: 'docs/api/openapi-large.json',
          outlineOnly: true,
        },
      })
      expect((outlineRes.structuredContent as { sectionCount: number }).sectionCount).toBeGreaterThan(1000)

      // 4. 全语言代码读取 + 数据库连接串密码脱敏 + 忽略目录校验
      const pyList = await client.callTool({
        name: 'read_code',
        arguments: { project: 'demo-py-service', language: 'python' },
      })
      const pyFiles = (pyList.structuredContent as { files: Array<{ path: string }> }).files.map(
        (f) => f.path,
      )
      expect(pyFiles).toContain('app/routers/inventory.py')
      expect(pyFiles.some((p) => p.includes('__pycache__'))).toBe(false)

      const pyRead = await client.callTool({
        name: 'read_code',
        arguments: { project: 'demo-py-service', path: 'app/routers/inventory.py' },
      })
      const pyContent = (pyRead.structuredContent as { content: string }).content
      expect(pyContent).not.toContain('super_secret_pw123')
      expect(pyContent).toContain('***[REDACTED]@db.internal')

      // 5. AST 文件符号大纲 (get_file_outline)
      const goOutline = await client.callTool({
        name: 'get_file_outline',
        arguments: { project: 'demo-go-service', path: 'internal/handler/billing.go' },
      })
      const goOutlineData = goOutline.structuredContent as {
        language: string
        parserEngine: string
        symbols: Array<{ name: string; kind: string }>
      }
      expect(goOutlineData.language).toBe('go')
      expect(goOutlineData.parserEngine).toBe('tree-sitter')
      expect(goOutlineData.symbols.map((s) => s.name)).toEqual(
        expect.arrayContaining(['ChargeHandler', 'RegisterBilling']),
      )

      // 6. AST 跨语言符号查找 (find_symbol)
      const findSymRes = await client.callTool({
        name: 'find_symbol',
        arguments: { symbol: 'BillingChargeReq', kind: 'struct', language: 'go' },
      })
      const findSymData = findSymRes.structuredContent as {
        totalMatched: number
        matches: Array<{ projectId: string; name: string; code?: string }>
      }
      expect(findSymData.totalMatched).toBe(1)
      expect(findSymData.matches[0].projectId).toBe('demo-go-service')
      expect(findSymData.matches[0].code).toContain('OrderNo string')

      // 7. 跨语言 AST 接口契约聚合 (inspect_endpoint)：TS / Go / Python
      const inspectTs = await client.callTool({
        name: 'inspect_endpoint',
        arguments: { project: 'demo-shop', endpoint: '/api/order/create' },
      })
      const inspectTsData = inspectTs.structuredContent as {
        codeBlocks: Array<{ path: string; language: string; parserEngine: string }>
        typeDefinitions: Array<{ typeName: string }>
      }
      expect(inspectTsData.codeBlocks[0].path).toBe('app/api/order.ts')
      expect(inspectTsData.codeBlocks[0].parserEngine).toBe('tree-sitter')
      expect(inspectTsData.typeDefinitions.map((t) => t.typeName)).toEqual(
        expect.arrayContaining(['CreateOrderReq', 'CreateOrderRes']),
      )

      const inspectPy = await client.callTool({
        name: 'inspect_endpoint',
        arguments: { project: 'demo-py-service', endpoint: '/api/py/inventory/reserve' },
      })
      const inspectPyData = inspectPy.structuredContent as {
        docSections: Array<{ path: string }>
        codeBlocks: Array<{ path: string; language: string; parserEngine: string }>
        typeDefinitions: Array<{ typeName: string; kind: string; code: string }>
      }
      expect(inspectPyData.docSections.length).toBeGreaterThan(0)
      expect(inspectPyData.codeBlocks[0].language).toBe('python')
      expect(inspectPyData.codeBlocks[0].parserEngine).toBe('tree-sitter')
      expect(inspectPyData.typeDefinitions.map((t) => t.typeName)).toContain('ReserveInventoryReq')

      // 跨项目不传 project 查询带前缀拼接路由，即使前面代码有纯文本引用也不漏掉服务端路由实现
      const inspectPyGlobal = await client.callTool({
        name: 'inspect_endpoint',
        arguments: { endpoint: '/api/py/inventory/reserve' },
      })
      const inspectPyGlobalData = inspectPyGlobal.structuredContent as {
        codeBlocks: Array<{ projectId: string; path: string; language: string }>
      }
      expect(inspectPyGlobalData.codeBlocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            projectId: 'demo-py-service',
            path: 'app/routers/inventory.py',
            language: 'python',
          }),
        ]),
      )

      // 8. 多语言端点提取与契约漂移检测 (list_endpoints)
      const endpointsGo = await client.callTool({
        name: 'list_endpoints',
        arguments: { project: 'demo-go-service', checkDrift: true },
      })
      const endpointsGoData = endpointsGo.structuredContent as {
        endpoints: Array<{ normalizedEndpoint: string; method: string; framework?: string }>
        drift: { matchedCount: number }
      }
      expect(endpointsGoData.endpoints).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            normalizedEndpoint: '/api/go/billing/charge',
            method: 'POST',
            framework: 'Go HTTP',
          }),
        ]),
      )
      expect(endpointsGoData.drift.matchedCount).toBeGreaterThanOrEqual(1)

      // 9. Git 变更感知 (recent_changes)
      const changesRes = await client.callTool({
        name: 'recent_changes',
        arguments: { project: 'demo-shop', includeDiff: true },
      })
      const changesData = changesRes.structuredContent as {
        projects: Array<{
          isGitRepo: boolean
          commits: Array<{ subject: string }>
          workingTreeChanges: Array<{ path: string }>
        }>
      }
      expect(changesData.projects[0].isGitRepo).toBe(true)
      expect(changesData.projects[0].workingTreeChanges.some((w) => w.path === 'app/types/order.ts')).toBe(
        true,
      )

      // 10. MCP Resources (code://) 与 Prompts
      const resList = await client.listResources()
      expect(resList.resources.some((r) => r.uri === 'code://projects')).toBe(true)

      const readOutlineRes = await client.readResource({
        uri: 'code://projects/demo-go-service/outline/internal/models/billing.go',
      })
      expect((readOutlineRes.contents[0] as { text: string }).text).toContain('BillingChargeReq')

      const promptsList = await client.listPrompts()
      expect(promptsList.prompts.map((p) => p.name)).toEqual(
        expect.arrayContaining(['contract_review', 'drift_audit', 'code_symbol_walkthrough']),
      )

      // 11. 敏感文件拦截 (.env.local 与 application-prod.yml) 并准确记入审计日志
      const envBlocked = await client.callTool({
        name: 'read_code',
        arguments: { project: 'demo-shop', path: '.env.local' },
      })
      expect(envBlocked.isError).toBe(true)

      const prodCfgBlocked = await client.callTool({
        name: 'read_code',
        arguments: { project: 'demo-py-service', path: 'app/routers/application-prod.yml' },
      })
      expect(prodCfgBlocked.isError).toBe(true)

      const errLogs = auditLogs.listRecent({ protocol: 'MCP', onlyErrors: true, limit: 10 })
      expect(errLogs.length).toBeGreaterThanOrEqual(2)
      expect(errLogs[0].ok).toBe(false)
      expect(errLogs[0].errorMessage).toContain('敏感')
    } finally {
      await transport.close()
    }
  })
})

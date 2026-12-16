import type http from 'node:http'
import fs from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpApp } from '../src/http-app.js'
import { isLocalHostHeader, isLocalhostRequest, isSameOriginAdminRequest } from '../src/security.js'
import { createTestWorkspaceFixture, type TestWorkspaceFixture } from './fixtures.js'

describe('Web 管理面板、多语言探测、热开关与 A2A 协议测试', () => {
  let fixture: TestWorkspaceFixture
  let server: http.Server
  let baseUrl = ''

  beforeAll(async () => {
    fixture = createTestWorkspaceFixture()
    const { app } = createHttpApp(fixture.config)

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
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

  it('本机回环、Host 白名单与同源 CSRF 守卫生效', () => {
    expect(isLocalhostRequest('127.0.0.1')).toBe(true)
    expect(isLocalhostRequest('::1')).toBe(true)
    expect(isLocalhostRequest('192.168.110.20')).toBe(false)
    expect(isLocalhostRequest('127.0.0.1', '192.168.110.20')).toBe(false)

    expect(isLocalHostHeader('127.0.0.1:3840')).toBe(true)
    expect(isLocalHostHeader('localhost:3840')).toBe(true)
    expect(isLocalHostHeader('evil.attacker.com:3840')).toBe(false)

    expect(isSameOriginAdminRequest('127.0.0.1:3840', 'http://127.0.0.1:3840', undefined)).toBe(true)
    expect(isSameOriginAdminRequest('127.0.0.1:3840', 'http://evil.com', undefined)).toBe(false)
  })

  it('代理头、跨站 Origin 访问管理界面或 API 返回 403', async () => {
    const htmlBlocked = await fetch(`${baseUrl}/`, {
      headers: { 'x-forwarded-for': '192.168.110.88' },
    })
    expect(htmlBlocked.status).toBe(403)

    const csrfBlocked = await fetch(`${baseUrl}/api/admin/token/reveal`, {
      method: 'POST',
      headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(csrfBlocked.status).toBe(403)
  })

  it('Agent Card 声明通用代码协作能力、仅包含启用 A2A 的项目且不泄露本地路径', async () => {
    const res = await fetch(`${baseUrl}/.well-known/agent.json`)
    expect(res.status).toBe(200)
    const card = (await res.json()) as {
      name: string
      version: string
      capabilities: { streaming: boolean }
      skills: Array<{ id: string }>
    }
    expect(card.name).toBe('code-relay-agent')
    expect(card.version).toBe('2.0.0')
    expect(card.capabilities.streaming).toBe(true)
    expect(card.skills.map((s) => s.id)).toEqual([
      'repo-demo-shop',
      'repo-demo-admin',
      'repo-demo-go-service',
      'repo-demo-py-service',
    ])
    expect(JSON.stringify(card)).not.toContain(fixture.rootDir)
  })

  it('A2A 支持特殊符号项目名、contextId 多轮继承、SSE 流式以及 file_outline / find_symbol', async () => {
    // 1. 含正则元字符的项目名 Demo.Admin+(V2) 不崩溃
    const specialRes = await fetch(`${baseUrl}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fixture.authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-special',
        method: 'message/send',
        params: {
          contextId: 'ctx-multi-turn-1',
          message: {
            role: 'user',
            parts: [{ kind: 'text', text: '查询 Demo.Admin+(V2) 的 /api/admin/login' }],
          },
        },
      }),
    })
    expect(specialRes.status).toBe(200)
    const specialBody = (await specialRes.json()) as {
      result: { status: { state: string } }
    }
    expect(specialBody.result.status.state).toBe('completed')

    // 2. 同 contextId 后续未提项目名时自动继承 demo-admin 作用域
    const followUp = await fetch(`${baseUrl}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fixture.authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-followup',
        method: 'message/send',
        params: {
          contextId: 'ctx-multi-turn-1',
          message: {
            role: 'user',
            parts: [{ kind: 'data', data: { action: 'overview' } }],
          },
        },
      }),
    })
    const followBody = (await followUp.json()) as {
      result: { artifacts: Array<{ parts: Array<{ data?: { projects?: Array<{ id: string }> } }> }> }
    }
    expect(followBody.result.artifacts[0].parts[0].data?.projects?.map((p) => p.id)).toEqual(['demo-admin'])

    // 3. A2A find_symbol 与 file_outline
    const symRes = await fetch(`${baseUrl}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fixture.authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-find-sym',
        method: 'message/send',
        params: {
          message: {
            role: 'user',
            parts: [{ kind: 'data', data: { action: 'find_symbol', symbol: 'ReserveInventoryReq' } }],
          },
        },
      }),
    })
    const symBody = (await symRes.json()) as {
      result: {
        status: { state: string }
        artifacts: Array<{ parts: Array<{ data?: { totalMatched?: number } }> }>
      }
    }
    expect(symBody.result.status.state).toBe('completed')
    expect(symBody.result.artifacts[0].parts[0].data?.totalMatched).toBe(1)

    // 4. SSE 流式响应（message/stream）
    const streamRes = await fetch(`${baseUrl}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fixture.authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-stream',
        method: 'message/stream',
        params: {
          message: {
            role: 'user',
            parts: [{ kind: 'data', data: { project: 'demo-shop', action: 'inspect_endpoint', endpoint: '/api/order/create' } }],
          },
        },
      }),
    })
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream')
    const sseText = await streamRes.text()
    expect(sseText).toContain('status-update')
    expect(sseText).toContain('artifact-update')
    expect(sseText).toContain('"state":"completed"')

    // 5. tasks/list 分页与状态过滤
    const listRes = await fetch(`${baseUrl}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fixture.authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-list',
        method: 'tasks/list',
        params: { limit: 2, offset: 0, state: 'completed' },
      }),
    })
    const listBody = (await listRes.json()) as { result: { total: number; tasks: unknown[] } }
    expect(listBody.result.total).toBeGreaterThanOrEqual(4)
    expect(listBody.result.tasks.length).toBe(2)
  })

  it('关闭项目 A2A/MCP 开关立即热生效，且自然语言提到禁用项目不会静默扩散', async () => {
    const patchOff = await fetch(`${baseUrl}/api/admin/projects/demo-shop`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enableMcp: false, enableA2a: false }),
    })
    expect(patchOff.status).toBe(200)

    const nlDenied = await fetch(`${baseUrl}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fixture.authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-nl-denied',
        method: 'message/send',
        params: {
          message: {
            role: 'user',
            parts: [{ kind: 'text', text: '查询 demo-shop 支付接口' }],
          },
        },
      }),
    })
    const nlDeniedBody = (await nlDenied.json()) as {
      result: { status: { state: string; message?: { parts: Array<{ text?: string }> } } }
    }
    expect(nlDeniedBody.result.status.state).toBe('failed')
    expect(nlDeniedBody.result.status.message?.parts[0]?.text).toContain('未启用 A2A')

    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${fixture.authToken}` } },
    })
    const client = new Client({ name: 'hot-toggle-check', version: '2.0.0' })
    await client.connect(transport)
    try {
      const listRes = await client.callTool({ name: 'list_projects', arguments: {} })
      const projects = (listRes.structuredContent as { projects: Array<{ id: string }> }).projects
      expect(projects.map((p) => p.id)).not.toContain('demo-shop')

      const denied = await client.callTool({
        name: 'list_api_docs',
        arguments: { project: 'demo-shop' },
      })
      expect(denied.isError).toBe(true)
    } finally {
      await transport.close()
    }

    await fetch(`${baseUrl}/api/admin/projects/demo-shop`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enableMcp: true, enableA2a: true }),
    })
    const persisted = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8')) as {
      projects: Array<{ id: string; enableMcp: boolean }>
    }
    expect(persisted.projects.find((p) => p.id === 'demo-shop')?.enableMcp).toBe(true)
  })

  it('控制台多语言探测（Nuxt/Go/Python）、体检、MCP Playground 调试与项目增删流程正常', async () => {
    // 1. 探测 Nuxt/TS 项目
    const probeRes = await fetch(`${baseUrl}/api/admin/probe-project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: fixture.shopDir }),
    })
    expect(probeRes.status).toBe(200)
    const probeBody = (await probeRes.json()) as {
      result: { suggestedStack: string; detectedDocsRoots: string[]; detectedCodeRoots: string[] }
    }
    expect(probeBody.result.suggestedStack).toContain('Nuxt')
    expect(probeBody.result.detectedDocsRoots).toEqual(['docs/api'])
    expect(probeBody.result.detectedCodeRoots).toEqual(
      expect.arrayContaining(['app/api', 'server/api', 'app/types']),
    )

    // 2. 探测 Go + Gin 项目
    const probeGoRes = await fetch(`${baseUrl}/api/admin/probe-project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: fixture.goDir }),
    })
    const probeGo = (await probeGoRes.json()) as {
      result: { suggestedStack: string; detectedCodeRoots: string[] }
    }
    expect(probeGo.result.suggestedStack).toContain('Go')
    expect(probeGo.result.suggestedStack).toContain('Gin')
    expect(probeGo.result.detectedCodeRoots).toContain('internal')

    // 3. 探测 Python + FastAPI + Pydantic 项目
    const probePyRes = await fetch(`${baseUrl}/api/admin/probe-project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: fixture.pyDir }),
    })
    const probePy = (await probePyRes.json()) as {
      result: { suggestedStack: string; detectedCodeRoots: string[] }
    }
    expect(probePy.result.suggestedStack).toContain('Python')
    expect(probePy.result.suggestedStack).toContain('FastAPI')
    expect(probePy.result.detectedCodeRoots).toEqual(
      expect.arrayContaining(['app/routers', 'app/schemas']),
    )

    // 4. 体检与 MCP Playground
    const healthRes = await fetch(`${baseUrl}/api/admin/projects/demo-shop/health`)
    expect(healthRes.status).toBe(200)
    const healthBody = (await healthRes.json()) as {
      report: { largeFiles: Array<{ path: string }>; versionedGroups: Array<{ latestPath: string }> }
    }
    expect(healthBody.report.largeFiles.some((f) => f.path.includes('openapi-large.json'))).toBe(true)
    expect(healthBody.report.versionedGroups.length).toBeGreaterThan(0)

    const mcpPlayRes = await fetch(`${baseUrl}/api/admin/test-mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'inspect_endpoint',
        arguments: { project: 'demo-shop', endpoint: '/api/order/create' },
      }),
    })
    expect(mcpPlayRes.status).toBe(200)
    const mcpPlayBody = (await mcpPlayRes.json()) as {
      ok: boolean
      result: { structuredContent: { codeBlocks: unknown[] } }
    }
    expect(mcpPlayBody.ok).toBe(true)
    expect(mcpPlayBody.result.structuredContent.codeBlocks.length).toBeGreaterThan(0)

    const addRes = await fetch(`${baseUrl}/api/admin/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'temp-check',
        name: 'TempCheck',
        root: fixture.adminDir,
        stack: 'Vue 3',
        docsRoots: ['docs/api'],
        codeRoots: ['src/api'],
      }),
    })
    expect(addRes.status).toBe(201)

    const delRes = await fetch(`${baseUrl}/api/admin/projects/temp-check`, { method: 'DELETE' })
    expect(delRes.status).toBe(200)
  })
})

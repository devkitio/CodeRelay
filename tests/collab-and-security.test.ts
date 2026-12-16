import fs from 'node:fs'
import type http from 'node:http'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { createHttpApp } from '../src/http-app.js'
import { isSensitiveSegment, redactSensitiveText } from '../src/security.js'
import { AuditLogStore } from '../src/store.js'
import { createTestWorkspaceFixture, type TestWorkspaceFixture } from './fixtures.js'

describe('安全治理、配置容错、多具名 Token 与日志持久化测试', () => {
  let fixture: TestWorkspaceFixture
  let remoteServer: http.Server
  let remoteBaseUrl = ''

  beforeAll(async () => {
    fixture = createTestWorkspaceFixture({
      adminAllowRemote: true,
      adminAuthToken: 'strong-admin-password-2026',
    })
    const { app } = createHttpApp(fixture.config)
    await new Promise<void>((resolve) => {
      remoteServer = app.listen(0, '127.0.0.1', () => {
        const addr = remoteServer.address()
        if (addr && typeof addr === 'object') {
          remoteBaseUrl = `http://127.0.0.1:${addr.port}`
        }
        resolve()
      })
    })
  })

  afterAll(async () => {
    if (remoteServer) {
      await new Promise<void>((resolve) => remoteServer.close(() => resolve()))
    }
    fixture.cleanup()
  })

  it('敏感文件名扩展规则与内容脱敏生效，且不误伤占位符', () => {
    expect(isSensitiveSegment('.npmrc')).toBe(true)
    expect(isSensitiveSegment('secrets.json')).toBe(true)
    expect(isSensitiveSegment('credentials.yaml')).toBe(true)
    expect(isSensitiveSegment('id_ed25519')).toBe(true)
    expect(isSensitiveSegment('server.p8')).toBe(true)
    expect(isSensitiveSegment('application-prod.yml')).toBe(true)
    expect(isSensitiveSegment('appsettings.Production.json')).toBe(true)

    const sample = [
      'Authorization: Bearer <MCP_AUTH_TOKEN>',
      'Authorization: Bearer real_super_long_secret_token_abcdefg123456',
      'OPENAI=sk-abcdefghijklmnopqrstuvwxyz1234',
      'AWS=AKIAIOSFODNN7EXAMPLE',
      'DSN=postgres://admin:super_pw_999@db.local:5432/app',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----',
    ].join('\n')

    const res = redactSensitiveText(sample)
    expect(res.redactedCount).toBe(5)
    expect(res.text).toContain('Bearer <MCP_AUTH_TOKEN>')
    expect(res.text).not.toContain('real_super_long_secret_token_abcdefg123456')
    expect(res.text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz1234')
    expect(res.text).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(res.text).not.toContain('super_pw_999')
    expect(res.text).toContain('postgres://admin:***[REDACTED]@db.local')
    expect(res.text).toContain('[REDACTED_PRIVATE_KEY]')
  })

  it('远程管理模式强制鉴权，拒绝无口令或错误口令请求', async () => {
    const noAuth = await fetch(`${remoteBaseUrl}/api/admin/overview`)
    expect(noAuth.status).toBe(401)

    const wrongAuth = await fetch(`${remoteBaseUrl}/api/admin/overview`, {
      headers: { 'x-admin-token': 'wrong-token' },
    })
    expect(wrongAuth.status).toBe(401)

    const okAuth = await fetch(`${remoteBaseUrl}/api/admin/overview`, {
      headers: { 'x-admin-token': fixture.adminAuthToken },
    })
    expect(okAuth.status).toBe(200)
  })

  it('多具名 Token 支持项目范围隔离、协议权限隔离并记录 clientName 与 JSONL 落盘', async () => {
    // 签发仅允许访问 demo-admin 的 MCP Token（禁用 A2A）
    const createRes = await fetch(`${remoteBaseUrl}/api/admin/tokens`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-token': fixture.adminAuthToken,
      },
      body: JSON.stringify({
        name: 'backend-admin-only',
        allowedProjects: ['demo-admin'],
        allowMcp: true,
        allowA2a: false,
      }),
    })
    expect(createRes.status).toBe(201)
    const { plainToken } = (await createRes.json()) as { plainToken: string }
    expect(plainToken).toMatch(/^ccm_/)

    // 1. A2A 被拒绝（403）
    const a2aBlocked = await fetch(`${remoteBaseUrl}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plainToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/list' }),
    })
    expect(a2aBlocked.status).toBe(403)

    // 2. MCP 只能看到 demo-admin，越权访问 demo-shop 报错
    const transport = new StreamableHTTPClientTransport(new URL(`${remoteBaseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${plainToken}` } },
    })
    const client = new Client({ name: 'scoped-client', version: '2.0.0' })
    await client.connect(transport)
    try {
      const listRes = await client.callTool({ name: 'list_projects', arguments: {} })
      const projects = (listRes.structuredContent as { projects: Array<{ id: string }> }).projects
      expect(projects.map((p) => p.id)).toEqual(['demo-admin'])

      const deniedShop = await client.callTool({
        name: 'list_api_docs',
        arguments: { project: 'demo-shop' },
      })
      expect(deniedShop.isError).toBe(true)
    } finally {
      await transport.close()
    }

    // 3. 审计日志包含 clientName 且 JSONL 文件已持久落盘并可重载
    const logsRes = await fetch(`${remoteBaseUrl}/api/admin/logs?protocol=MCP`, {
      headers: { 'x-admin-token': fixture.adminAuthToken },
    })
    const logsBody = (await logsRes.json()) as {
      logs: Array<{ clientName: string; ok: boolean }>
    }
    expect(logsBody.logs.some((l) => l.clientName === 'backend-admin-only')).toBe(true)
    expect(fs.existsSync(fixture.auditLogPath)).toBe(true)

    const reloadedStore = new AuditLogStore(50, fixture.auditLogPath)
    expect(reloadedStore.listRecent(20).some((l) => l.clientName === 'backend-admin-only')).toBe(true)
  })

  it('loadConfig 能阻断远程裸奔、重复 ID 与非法白名单，且单项目路径缺失仅降级不崩', () => {
    const tmp = fs.mkdtempSync(path.join(fixture.rootDir, 'cfg-check-'))
    const envBackup = { ...process.env }

    try {
      process.env.MCP_AUTH_TOKEN = 'test-strong-token-abcdefg123456'
      process.env.ADMIN_ALLOW_REMOTE = 'true'
      process.env.ADMIN_AUTH_TOKEN = ''

      const cfgFile = path.join(tmp, 'projects.config.json')
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({
          projects: [
            {
              id: 'ok-proj',
              name: 'OkProj',
              root: fixture.shopDir,
              stack: 'Vue',
              docsRoots: ['docs/api'],
              codeRoots: ['app/api'],
            },
            {
              id: 'offline-proj',
              name: 'OfflineProj',
              root: path.join(tmp, 'not-exists'),
              stack: 'React',
              docsRoots: ['docs/api'],
              codeRoots: ['src/api'],
            },
          ],
        }),
      )

      // 1. 远程开启但无 ADMIN_AUTH_TOKEN 必须抛出错误
      expect(() => loadConfig(tmp)).toThrow(/ADMIN_AUTH_TOKEN/)

      // 2. 改为本机模式后，单项目路径缺失应降级为 unavailable 而非阻断启动
      process.env.ADMIN_ALLOW_REMOTE = 'false'
      const loaded = loadConfig(tmp)
      expect(loaded.projects.find((p) => p.id === 'ok-proj')?.status).toBe('ready')
      expect(loaded.projects.find((p) => p.id === 'offline-proj')?.status).toBe('unavailable')

      // 3. 重复 ID 与非法白名单必须被 loadConfig 拦截
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({
          projects: [
            {
              id: 'dup',
              name: 'A',
              root: fixture.shopDir,
              stack: 'Vue',
              docsRoots: ['../secret'],
              codeRoots: ['app/api'],
            },
          ],
        }),
      )
      expect(() => loadConfig(tmp)).toThrow(/非法路径段/)
    } finally {
      process.env = envBackup
    }
  })
})

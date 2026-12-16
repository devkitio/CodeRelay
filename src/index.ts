import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import { createHttpApp, getLanIPv4Addresses } from './http-app.js'

function main() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const projectRoot = path.resolve(__dirname, '..')
  const config = loadConfig(projectRoot)
  const { app, store } = createHttpApp(config)

  const server = app.listen(config.port, config.host, () => {
    const all = store.listAll()
    const unavailable = all.filter((p) => p.status !== 'ready')
    const allLanIps = getLanIPv4Addresses()
    const primaryLanIps = allLanIps.filter(
      (ip) => ip.startsWith('192.168.') || ip.startsWith('10.'),
    )
    const displayIps = primaryLanIps.length > 0 ? primaryLanIps : allLanIps.slice(0, 2)

    console.log(`[code-relay] CodeRelay 代码协作网关已启动（AST 全语言只读模式，支持动态开关热生效）`)
    console.log(
      `  Web 管理面板（${config.adminAllowRemote ? '远程口令鉴权' : '仅本机回环'}）: http://127.0.0.1:${config.port}/`,
    )
    console.log(`  本机健康检查:          http://127.0.0.1:${config.port}/health`)
    for (const ip of displayIps) {
      console.log(`  局域网 MCP 入口:       http://${ip}:${config.port}/mcp`)
      console.log(`  局域网 A2A Agent Card: http://${ip}:${config.port}/.well-known/agent.json`)
      console.log(`  局域网 A2A RPC 入口:   http://${ip}:${config.port}/a2a`)
    }
    console.log(
      `  已纳管项目 (${all.length}): ${all
        .map(
          (p) =>
            `${p.id}[${p.status === 'ready' ? '就绪' : '离线'},MCP:${p.enableMcp ? '开' : '关'},A2A:${p.enableA2a ? '开' : '关'}]`,
        )
        .join(', ')}`,
    )
    if (unavailable.length > 0) {
      for (const p of unavailable) {
        console.warn(`  [警告] 项目 ${p.id} 处于离线降级状态：${p.statusError}`)
      }
    }
    console.log(`  鉴权已启用（主 Token 与具名哈希 Token，日志不输出明文）`)
  })

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\n[code-relay] 收到 ${signal}，正在优雅关闭服务...`)
    const forceTimer = setTimeout(() => {
      console.warn('[code-relay] 等待连接关闭超时，强制退出进程')
      process.exit(1)
    }, 5000)
    forceTimer.unref()

    server.close(() => {
      clearTimeout(forceTimer)
      process.exit(0)
    })
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main()

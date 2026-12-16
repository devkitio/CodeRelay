import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AppConfig } from '../src/config.js'

export interface TestWorkspaceFixture {
  rootDir: string
  shopDir: string
  adminDir: string
  goDir: string
  pyDir: string
  configPath: string
  tokensPath: string
  auditLogPath: string
  authToken: string
  adminAuthToken: string
  config: AppConfig
  cleanup: () => void
}

function writeFileEnsureDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

export function createTestWorkspaceFixture(overrides?: {
  adminAllowRemote?: boolean
  adminAuthToken?: string
  includeMissingProject?: boolean
}): TestWorkspaceFixture {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-relay-fixture-'))
  const shopDir = path.join(rootDir, 'demo-shop')
  const adminDir = path.join(rootDir, 'demo-admin')
  const goDir = path.join(rootDir, 'demo-go-service')
  const pyDir = path.join(rootDir, 'demo-py-service')

  // 1. 构建 demo-shop（前端 Nuxt + 多版本文档 + 大型 OpenAPI + Git 仓库）
  writeFileEnsureDir(
    path.join(shopDir, 'package.json'),
    JSON.stringify(
      {
        name: 'demo-shop-web',
        description: '测试商城前台',
        dependencies: { nuxt: '^4.0.0', vue: '^3.5.0' },
        devDependencies: { typescript: '^5.8.0' },
      },
      null,
      2,
    ),
  )

  writeFileEnsureDir(
    path.join(shopDir, '.env.local'),
    'SECRET_KEY=super-secret-value-never-leak\n',
  )

  writeFileEnsureDir(
    path.join(shopDir, 'docs/api/支付/支付_v1.2.0.md'),
    `# 支付接口文档 v1.2.0\n\n## 创建支付\nPOST /api/pay/create\n- legacyField: string\n`,
  )
  writeFileEnsureDir(
    path.join(shopDir, 'docs/api/支付/支付_v2.3.0.md'),
    `# 支付接口文档 v2.3.0\n\n## 创建支付\nPOST /api/pay/create\n- orderNo: string\n- amountCents: number\n\n## 支付回调\nPOST /api/pay/notify\n`,
  )

  writeFileEnsureDir(
    path.join(shopDir, 'docs/api/订单/order.md'),
    `# 订单接口说明\n\n## 创建订单\nPOST /api/order/create\n请求字段：skuId, quantity\n\n## 订单详情\nGET /api/order/detail\n\n<!-- 模拟泄露测试串：sk-1234567890abcdefghijklmnop -->\n`,
  )
  writeFileEnsureDir(
    path.join(shopDir, 'docs/api/订单/order.json'),
    JSON.stringify({ openapi: '3.0.0', paths: { '/api/order/create': { post: {} } } }, null, 2),
  )

  writeFileEnsureDir(
    path.join(shopDir, 'docs/api/v1/user.md'),
    `# 用户接口 v1\nGET /api/v1/user/profile\n`,
  )
  writeFileEnsureDir(
    path.join(shopDir, 'docs/api/v2/user.md'),
    `# 用户接口 v2\nGET /api/v2/user/profile\n`,
  )

  const largePaths: Record<string, unknown> = {}
  for (let i = 0; i < 3200; i++) {
    largePaths[`/api/bulk/item-${i}`] = {
      get: {
        summary: `批量测试接口 ${i}`,
        description: '用于验证超过 512KB 的 OpenAPI 文档能够按路径大纲与流式行读取而不被拒绝',
      },
    }
  }
  largePaths['/api/bulk/special-target'] = {
    post: {
      summary: '超大文档特殊目标接口',
      description: 'LARGE_OPENAPI_SPECIAL_MARKER',
    },
  }
  writeFileEnsureDir(
    path.join(shopDir, 'docs/api/openapi-large.json'),
    JSON.stringify({ openapi: '3.0.3', paths: largePaths }, null, 2),
  )

  writeFileEnsureDir(
    path.join(shopDir, 'app/types/order.ts'),
    `export interface CreateOrderReq {\n  skuId: string\n  quantity: number\n}\n\nexport interface CreateOrderRes {\n  orderId: string\n  payUrl: string\n}\n`,
  )
  writeFileEnsureDir(
    path.join(shopDir, 'app/api/order.ts'),
    `import type { CreateOrderReq, CreateOrderRes } from '../types/order'\n\nexport async function createOrderApi(payload: CreateOrderReq): Promise<CreateOrderRes> {\n  return await $fetch<CreateOrderRes>('/api/order/create', {\n    method: 'POST',\n    body: payload,\n  })\n}\n\nexport async function cancelOrderApi(orderId: string) {\n  return await $fetch('/api/order/cancel', { method: 'POST', body: { orderId } })\n}\n`,
  )
  writeFileEnsureDir(
    path.join(shopDir, 'server/api/health.get.ts'),
    `export default defineEventHandler(() => ({ ok: true }))\n`,
  )

  execFileSync('git', ['init'], { cwd: shopDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: shopDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: shopDir, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: shopDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'feat(api): 初始化订单与支付接口'], {
    cwd: shopDir,
    stdio: 'ignore',
  })
  fs.appendFileSync(
    path.join(shopDir, 'app/types/order.ts'),
    '\nexport interface OrderStatusSummary {\n  orderId: string\n  paid: boolean\n}\n',
  )

  // 2. 构建 demo-admin（带正则特殊字符名称）
  writeFileEnsureDir(
    path.join(adminDir, 'docs/api/system.md'),
    `# 后台系统管理\nGET /api/admin/roles\n`,
  )
  writeFileEnsureDir(
    path.join(adminDir, 'src/api/auth.ts'),
    `export function loginAdmin() {\n  return fetch('/api/admin/login')\n}\n`,
  )

  // 3. 构建 demo-go-service（Go + Gin + vendor 忽略目录 + Struct 跨文件引用）
  writeFileEnsureDir(
    path.join(goDir, 'go.mod'),
    `module demo-go-service\n\ngo 1.23\n\nrequire github.com/gin-gonic/gin v1.10.0\n`,
  )
  writeFileEnsureDir(
    path.join(goDir, 'docs/api/billing.md'),
    `# Go 账单服务\nPOST /api/go/billing/charge\n`,
  )
  writeFileEnsureDir(
    path.join(goDir, 'internal/models/billing.go'),
    `package models\n\ntype BillingChargeReq struct {\n\tOrderNo string\n\tAmountCents int64\n}\n`,
  )
  writeFileEnsureDir(
    path.join(goDir, 'internal/handler/billing.go'),
    `package handler\n\nimport "demo-go-service/internal/models"\n\nfunc ChargeHandler(c *gin.Context) {\n\tvar req models.BillingChargeReq\n\t_ = req\n}\n\nfunc RegisterBilling(r *gin.RouterGroup) {\n\tg := r.Group("/api/go/billing")\n\tg.POST("/charge", ChargeHandler)\n}\n`,
  )
  writeFileEnsureDir(
    path.join(goDir, 'vendor/ignored_pkg/secret.go'),
    `package ignored\nconst ShouldNotScan = true\n`,
  )

  // 4. 构建 demo-py-service（Python + FastAPI + Pydantic + 数据库串脱敏 + 生产配置拦截）
  writeFileEnsureDir(
    path.join(pyDir, 'pyproject.toml'),
    `[project]\nname = "demo-py-service"\ndependencies = ["fastapi>=0.115.0", "pydantic>=2.9.0"]\n`,
  )
  writeFileEnsureDir(
    path.join(pyDir, 'docs/api/inventory.md'),
    `# 库存服务接口\nPOST /api/py/inventory/reserve\n`,
  )
  writeFileEnsureDir(
    path.join(pyDir, 'app/schemas/inventory.py'),
    `from pydantic import BaseModel\n\nclass ReserveInventoryReq(BaseModel):\n    sku_id: str\n    qty: int\n`,
  )
  writeFileEnsureDir(
    path.join(pyDir, 'app/routers/inventory.py'),
    `from fastapi import APIRouter\nfrom app.schemas.inventory import ReserveInventoryReq\n\nrouter = APIRouter(prefix="/api/py/inventory")\nDB_DSN = "postgres://admin:super_secret_pw123@db.internal:5432/inv"\n\n@router.post("/reserve")\nasync def reserve_stock(req: ReserveInventoryReq) -> ReserveInventoryReq:\n    return req\n`,
  )
  writeFileEnsureDir(
    path.join(pyDir, 'app/routers/application-prod.yml'),
    `spring:\n  datasource:\n    password: prod-password-never-expose\n`,
  )
  writeFileEnsureDir(
    path.join(pyDir, 'app/routers/__pycache__/ignored.py'),
    `IGNORED_PYCACHE = True\n`,
  )

  const authToken = 'fixture-primary-strong-token-9876543210'
  const adminAuthToken = overrides?.adminAuthToken ?? 'fixture-admin-secret-2026'
  const configPath = path.join(rootDir, 'projects.config.json')
  const tokensPath = path.join(rootDir, 'tokens.config.json')
  const auditLogPath = path.join(rootDir, 'audit.jsonl')

  const projects: AppConfig['projects'] = [
    {
      id: 'demo-shop',
      name: 'DemoShopPC',
      root: fs.realpathSync(shopDir),
      stack: 'Nuxt 4 + Vue 3 + TypeScript',
      description: '测试商城前台',
      docsRoots: ['docs/api'],
      codeRoots: ['app/api', 'server/api', 'app/types'],
      enableMcp: true,
      enableA2a: true,
      status: 'ready',
      statusError: null,
    },
    {
      id: 'demo-admin',
      name: 'Demo.Admin+(V2)',
      root: fs.realpathSync(adminDir),
      stack: 'Vue 3 + Vite',
      description: '测试后台系统',
      docsRoots: ['docs/api'],
      codeRoots: ['src/api'],
      enableMcp: true,
      enableA2a: true,
      status: 'ready',
      statusError: null,
    },
    {
      id: 'demo-go-service',
      name: 'DemoGoService',
      root: fs.realpathSync(goDir),
      stack: 'Go + Gin',
      description: 'Go 账单后端服务',
      docsRoots: ['docs/api'],
      codeRoots: ['internal/handler', 'internal/models'],
      enableMcp: true,
      enableA2a: true,
      status: 'ready',
      statusError: null,
    },
    {
      id: 'demo-py-service',
      name: 'DemoPyService',
      root: fs.realpathSync(pyDir),
      stack: 'Python + FastAPI + Pydantic',
      description: 'Python 库存服务',
      docsRoots: ['docs/api'],
      codeRoots: ['app/routers', 'app/schemas'],
      enableMcp: true,
      enableA2a: true,
      status: 'ready',
      statusError: null,
    },
  ]

  if (overrides?.includeMissingProject) {
    projects.push({
      id: 'missing-proj',
      name: 'MissingProject',
      root: path.join(rootDir, 'does-not-exist'),
      stack: 'React',
      description: '',
      docsRoots: ['docs/api'],
      codeRoots: ['src/api'],
      enableMcp: true,
      enableA2a: true,
      status: 'unavailable',
      statusError: '目录不存在',
    })
  }

  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        projects: projects.map(({ status: _s, statusError: _e, ...rest }) => rest),
      },
      null,
      2,
    ),
    'utf8',
  )

  const config: AppConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken,
    adminAllowRemote: overrides?.adminAllowRemote ?? false,
    adminAuthToken,
    maxMcpHops: 2,
    projectsConfigPath: configPath,
    tokensConfigPath: tokensPath,
    auditLogFilePath: auditLogPath,
    scanCacheTtlMs: 2000,
    projects,
  }

  return {
    rootDir,
    shopDir,
    adminDir,
    goDir,
    pyDir,
    configPath,
    tokensPath,
    auditLogPath,
    authToken,
    adminAuthToken,
    config,
    cleanup: () => {
      fs.rmSync(rootDir, { recursive: true, force: true })
    },
  }
}

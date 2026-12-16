import { describe, expect, it } from 'vitest'
import {
  detectLanguageByPath,
  extractEnclosingBlockAst,
  extractEndpointsFromFileAst,
  extractFileSymbols,
  extractReferencedTypeNamesAst,
  getSupportedAstLanguages,
} from '../src/ast-engine.js'

describe('多语言 Tree-sitter AST 解析引擎', () => {
  it('能动态发现本机加载的多种语言 WASM grammar 并准确识别语言类型', () => {
    const langs = getSupportedAstLanguages()
    expect(langs).toEqual(expect.arrayContaining(['typescript', 'go', 'python', 'java', 'rust']))
    expect(detectLanguageByPath('app/api/order.ts')).toBe('typescript')
    expect(detectLanguageByPath('pages/index.vue')).toBe('vue')
    expect(detectLanguageByPath('internal/handler/pay.go')).toBe('go')
    expect(detectLanguageByPath('app/routers/orders.py')).toBe('python')
    expect(detectLanguageByPath('src/main/java/OrderController.java')).toBe('java')
    expect(detectLanguageByPath('src/handlers/order.rs')).toBe('rust')
    expect(detectLanguageByPath('proto/order.proto')).toBe('proto')
  })

  it('支持 TypeScript 与 Vue SFC (<script setup lang="ts">) 的真实 Tree-sitter AST 解析', async () => {
    const tsCode = [
      'export interface OrderReq { skuId: string }',
      'export type OrderId = string',
      'export async function createOrder(req: OrderReq): Promise<OrderId> {',
      '  return req.skuId',
      '}',
    ].join('\n')

    const tsOutline = await extractFileSymbols('src/api/order.ts', tsCode)
    expect(tsOutline.parserEngine).toBe('tree-sitter')
    expect(tsOutline.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining(['interface:OrderReq', 'type:OrderId', 'function:createOrder']),
    )

    const vueCode = [
      '<template><div>{{ title }}</div></template>',
      '<script setup lang="ts">',
      'interface LocalProps { id: number }',
      'function submitForm(payload: LocalProps) {',
      '  return payload.id',
      '}',
      '</script>',
    ].join('\n')
    const vueOutline = await extractFileSymbols('components/OrderForm.vue', vueCode)
    expect(vueOutline.language).toBe('vue')
    expect(vueOutline.parserEngine).toBe('tree-sitter')
    const fnSym = vueOutline.symbols.find((s) => s.name === 'submitForm')
    expect(fnSym?.startLine).toBe(4)
    expect(fnSym?.endLine).toBe(6)
  })

  it('支持 Go / Python / Java / Rust 的 AST 符号、包围块（含装饰器）与框架路由拼接提取', async () => {
    // 1. Go (Gin Group 前缀拼接 + struct + method)
    const goCode = [
      'package handler',
      '',
      'type PayOrderReq struct {',
      '  OrderNo string',
      '}',
      '',
      'type PayHandler struct{}',
      '',
      'func (h *PayHandler) CreatePay(c *gin.Context) {',
      '  var req PayOrderReq',
      '  _ = req',
      '}',
      '',
      'func RegisterRoutes(r *gin.RouterGroup) {',
      '  payGroup := r.Group("/api/v2/pay")',
      '  payGroup.POST("/create", nil)',
      '}',
    ].join('\n')
    const goOutline = await extractFileSymbols('internal/handler/pay.go', goCode)
    expect(goOutline.parserEngine).toBe('tree-sitter')
    expect(goOutline.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining(['struct:PayOrderReq', 'method:CreatePay', 'function:RegisterRoutes']),
    )
    const goMethod = goOutline.symbols.find((s) => s.name === 'CreatePay')
    expect(goMethod?.containerName).toBe('PayHandler')

    const goBlock = await extractEnclosingBlockAst('internal/handler/pay.go', goCode, 10)
    expect(goBlock.parserEngine).toBe('tree-sitter')
    expect(goBlock.symbolName).toBe('CreatePay')
    expect(goBlock.startLine).toBe(9)
    expect(goBlock.endLine).toBe(12)

    const goRefs = await extractReferencedTypeNamesAst('internal/handler/pay.go', goCode, 9, 12)
    expect(goRefs).toContain('PayOrderReq')

    const goEndpoints = await extractEndpointsFromFileAst('internal/handler/pay.go', goCode, 'internal/handler/pay.go')
    expect(goEndpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: '/api/v2/pay/create',
          method: 'POST',
          framework: 'Go HTTP',
        }),
      ]),
    )

    // 2. Python (FastAPI APIRouter prefix + @router.post 装饰器包含)
    const pyCode = [
      'from fastapi import APIRouter',
      'from schemas.order import OrderCreateSchema',
      '',
      'router = APIRouter(prefix="/api/orders")',
      '',
      '@router.post("/submit")',
      'async def submit_order(req: OrderCreateSchema) -> OrderCreateSchema:',
      '    return req',
    ].join('\n')
    const pyOutline = await extractFileSymbols('app/routers/orders.py', pyCode)
    expect(pyOutline.parserEngine).toBe('tree-sitter')
    const pyFn = pyOutline.symbols.find((s) => s.name === 'submit_order')
    expect(pyFn?.startLine).toBe(6)
    expect(pyFn?.endLine).toBe(8)

    const pyBlock = await extractEnclosingBlockAst('app/routers/orders.py', pyCode, 7)
    expect(pyBlock.parserEngine).toBe('tree-sitter')
    expect(pyBlock.code).toContain('@router.post("/submit")')

    const pyRefs = await extractReferencedTypeNamesAst('app/routers/orders.py', pyCode, 6, 8)
    expect(pyRefs).toContain('OrderCreateSchema')

    const pyEndpoints = await extractEndpointsFromFileAst('app/routers/orders.py', pyCode, 'app/routers/orders.py')
    expect(pyEndpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: '/api/orders/submit',
          method: 'POST',
          framework: 'FastAPI/Flask',
        }),
      ]),
    )

    // 3. Java (Spring @RequestMapping + @PostMapping)
    const javaCode = [
      '@RestController',
      '@RequestMapping("/api/users")',
      'public class UserController {',
      '  @PostMapping("/register")',
      '  public UserProfileRes register(@RequestBody RegisterUserReq req) {',
      '    return null;',
      '  }',
      '}',
    ].join('\n')
    const javaOutline = await extractFileSymbols('src/main/java/UserController.java', javaCode)
    expect(javaOutline.parserEngine).toBe('tree-sitter')
    expect(javaOutline.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining(['class:UserController', 'method:register']),
    )
    const javaEndpoints = await extractEndpointsFromFileAst(
      'src/main/java/UserController.java',
      javaCode,
      'src/main/java/UserController.java',
    )
    expect(javaEndpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: '/api/users/register',
          method: 'POST',
          framework: 'Spring',
        }),
      ]),
    )

    // 4. Rust (struct + impl + #[get("/...")])
    const rustCode = [
      'pub struct HealthRes { ok: bool }',
      '#[get("/api/rust/health")]',
      'async fn health_check() -> HealthRes {',
      '  HealthRes { ok: true }',
      '}',
    ].join('\n')
    const rustOutline = await extractFileSymbols('src/handlers/health.rs', rustCode)
    expect(rustOutline.parserEngine).toBe('tree-sitter')
    expect(rustOutline.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining(['struct:HealthRes', 'function:health_check']),
    )
    const rustEndpoints = await extractEndpointsFromFileAst('src/handlers/health.rs', rustCode, 'src/handlers/health.rs')
    expect(rustEndpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: '/api/rust/health',
          method: 'GET',
        }),
      ]),
    )
  })

  it('对于无 WASM 的 .proto 文件也能优雅降级并提取 service / rpc / message', async () => {
    const protoCode = [
      'syntax = "proto3";',
      'package payment.v1;',
      '',
      'message CreatePayRequest {',
      '  string order_id = 1;',
      '}',
      '',
      'service PaymentService {',
      '  rpc CreatePay (CreatePayRequest) returns (CreatePayResponse);',
      '}',
    ].join('\n')

    const outline = await extractFileSymbols('proto/payment.proto', protoCode)
    expect(outline.language).toBe('proto')
    expect(outline.parserEngine).toBe('fallback')
    expect(outline.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining(['struct:CreatePayRequest', 'service:PaymentService', 'rpc:CreatePay']),
    )

    const endpoints = await extractEndpointsFromFileAst('proto/payment.proto', protoCode, 'proto/payment.proto')
    expect(endpoints).toEqual([
      {
        endpoint: '/payment.v1.PaymentService/CreatePay',
        method: 'RPC',
        line: 9,
        role: 'rpc',
        framework: 'gRPC/Protobuf',
      },
    ])
  })

  it('回归验证：signature 脱敏、Vue 双 script 块、Go 多级 Group、Spring 无类前缀与顶层 import 类型提取', async () => {
    // 1. signature 敏感信息脱敏
    const secretTs = [
      'export const DB_DSN = "postgres://admin:super_secret_pw@db.internal:5432/prod"',
      'export const API_KEY = "sk-abcdefghijklmnopqrstuvwxyz123456"',
    ].join('\n')
    const secOutline = await extractFileSymbols('src/config/db.ts', secretTs)
    const dsnSym = secOutline.symbols.find((s) => s.name === 'DB_DSN')
    const keySym = secOutline.symbols.find((s) => s.name === 'API_KEY')
    expect(dsnSym?.signature).not.toContain('super_secret_pw')
    expect(dsnSym?.signature).toContain('***[REDACTED]@db.internal')
    expect(keySym?.signature).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')

    // 2. Vue 3 双 <script> 块（普通 <script lang="ts"> + <script setup lang="ts">）
    const dualVue = [
      '<script lang="ts">',
      'export interface DualProps { id: string }',
      '</script>',
      '<script setup lang="ts">',
      'function submitDual(p: DualProps) { return p.id }',
      '</script>',
    ].join('\n')
    const dualOutline = await extractFileSymbols('components/Dual.vue', dualVue)
    expect(dualOutline.symbols.map((s) => `${s.kind}:${s.name}:${s.startLine}`)).toEqual(
      expect.arrayContaining(['interface:DualProps:2', 'function:submitDual:5']),
    )

    // 3. Go 多级嵌套 Group 前缀拼接
    const nestedGo = [
      'package router',
      'func Setup(r *gin.Engine) {',
      '  v1 := r.Group("/api/v1")',
      '  pay := v1.Group("/pay")',
      '  pay.POST("/refund", nil)',
      '}',
    ].join('\n')
    const nestedGoEps = await extractEndpointsFromFileAst('router/pay.go', nestedGo, 'router/pay.go')
    expect(nestedGoEps).toEqual([
      expect.objectContaining({
        endpoint: '/api/v1/pay/refund',
        method: 'POST',
        framework: 'Go HTTP',
      }),
    ])

    // 4. Spring 无类注解时不误拿首个方法 @RequestMapping 当类前缀，且注解行不重复生成 REF 噪音
    const springNoCls = [
      '@RestController',
      'public class OrderController {',
      '  @RequestMapping("/api/orders/detail")',
      '  public String detail() { return "ok"; }',
      '}',
    ].join('\n')
    const springEps = await extractEndpointsFromFileAst(
      'src/main/java/OrderController.java',
      springNoCls,
      'src/main/java/OrderController.java',
    )
    expect(springEps).toEqual([
      expect.objectContaining({
        endpoint: '/api/orders/detail',
        method: 'ANY',
        framework: 'Spring',
      }),
    ])

    // 5. 顶层 import 类型名收集（即使函数体仅传透未再显式注解）
    const jsWithTypeImport = [
      'import type { ImportedOrderDTO } from "../types/order"',
      'export function passThrough(data) {',
      '  return data',
      '}',
    ].join('\n')
    const refTypes = await extractReferencedTypeNamesAst('src/api/pass.ts', jsWithTypeImport, 2, 4)
    expect(refTypes).toContain('ImportedOrderDTO')
  })
})

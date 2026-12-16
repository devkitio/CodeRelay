import { describe, expect, it } from 'vitest'
import { groupAndRankDocs, parseDocIdentity } from '../src/versioning.js'

describe('文档版本解析与分组排序', () => {
  it('能正确识别下划线与横杠版本号、日期后缀与全角/半角副本后缀', () => {
    const a = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/支付/支付/支付_v1.2.0.md',
      mtimeMs: 1000,
      sizeBytes: 100,
    })
    const b = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/支付/支付/支付_v2.3.0.md',
      mtimeMs: 900,
      sizeBytes: 200,
    })
    const c = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/支付/支付/支付-v1.1.0.md',
      mtimeMs: 800,
      sizeBytes: 150,
    })

    expect(a.groupKey).toBe(b.groupKey)
    expect(b.groupKey).toBe(c.groupKey)
    expect(b.versionText).toBe('2.3.0')

    const ranked = groupAndRankDocs([a, b, c])
    const latest = ranked.find((d) => d.relativePath.endsWith('支付_v2.3.0.md'))
    const middle = ranked.find((d) => d.relativePath.endsWith('支付_v1.2.0.md'))
    const oldest = ranked.find((d) => d.relativePath.endsWith('支付-v1.1.0.md'))

    expect(latest?.isLatest).toBe(true)
    expect(latest?.olderVersionCount).toBe(2)
    expect(latest?.newerVersionCount).toBe(0)
    expect(middle?.isLatest).toBe(false)
    expect(middle?.olderVersionCount).toBe(1)
    expect(middle?.newerVersionCount).toBe(1)
    expect(oldest?.olderVersionCount).toBe(0)
    expect(oldest?.newerVersionCount).toBe(2)
    expect(middle?.latestPath).toBe('docs/api/支付/支付/支付_v2.3.0.md')
  })

  it('扩展名不同时不会误合并为同一版本组（如 order.md 与 order.json）', () => {
    const md = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/订单/order.md',
      mtimeMs: 1000,
      sizeBytes: 100,
    })
    const json = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/订单/order.json',
      mtimeMs: 2000,
      sizeBytes: 200,
    })

    expect(md.groupKey).not.toBe(json.groupKey)
    const ranked = groupAndRankDocs([md, json])
    expect(ranked.every((d) => d.isLatest)).toBe(true)
  })

  it('能识别预发布版本、单段大版本、目录级版本与全角副本（1）', () => {
    const beta = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/pay_v2.0.0-beta.1.md',
      mtimeMs: 2000,
      sizeBytes: 100,
    })
    const stable = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/pay_v2.0.0.md',
      mtimeMs: 1000,
      sizeBytes: 100,
    })
    expect(beta.groupKey).toBe(stable.groupKey)
    const rankedPre = groupAndRankDocs([beta, stable])
    expect(rankedPre.find((d) => d.relativePath.endsWith('pay_v2.0.0.md'))?.isLatest).toBe(true)

    const dirV1 = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/v1/user_20261001.md',
      mtimeMs: 1000,
      sizeBytes: 100,
    })
    const dirV2 = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/v2/user_20261201.md',
      mtimeMs: 900,
      sizeBytes: 100,
    })
    expect(dirV1.groupKey).toBe(dirV2.groupKey)
    expect(dirV2.dateSuffix).toBe('2026-12-01')
    const rankedDir = groupAndRankDocs([dirV1, dirV2])
    expect(rankedDir.find((d) => d.relativePath.includes('/v2/'))?.isLatest).toBe(true)

    const fullWidthCopy = parseDocIdentity({
      projectId: 'demo-shop',
      relativePath: 'docs/api/工单/ticket-api（2）.md',
      mtimeMs: 2000,
      sizeBytes: 100,
    })
    expect(fullWidthCopy.isDuplicateCopy).toBe(true)
    expect(fullWidthCopy.copyNumber).toBe(2)
    expect(fullWidthCopy.baseName).toBe('ticket-api')
  })
})

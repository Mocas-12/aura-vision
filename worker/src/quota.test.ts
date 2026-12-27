import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from './worker.js'
import { ipBucket } from './quota.js'
import { fakeQuotaNamespace } from './quota-fake'

const IMAGE = Buffer.from('tiny-frame').toString('base64')
const DEVICE = '11111111-1111-4111-8111-111111111111'

const fetchMock = vi.fn()
let env: Record<string, unknown>
let ipSeq = 0
let answerSeq = 0
let ip: string

const post = (path: string, body: unknown, from = ip) =>
  worker.fetch(
    new Request(`https://worker.test${path}`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': from },
      body: JSON.stringify(body),
    }),
    env,
  )

function sse(text: string) {
  const events = text ? [`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`] : []
  return new Response([...events, 'data: [DONE]\n\n'].join(''))
}

// Reads the body to the end, as the real page does. Each call may use its own
// IP so the per-minute limiter stays out of the way.
async function identify(deviceId: string | undefined, from = `10.0.${++ipSeq >> 8}.${ipSeq & 255}`, stream = true) {
  const res = await post('/', { imageDataUrl: IMAGE, stream, deviceId }, from)
  await res.text()
  return res.status
}

beforeEach(() => {
  ip = `10.9.0.${++ipSeq}`
  env = {
    NVIDIA_API_KEY: 'k',
    QUOTA: fakeQuotaNamespace(),
    ACTIVATION_CODES: 'GOOD-CODE',
    FREE_QUOTA: '3',
    FREE_IP_DAILY_LIMIT: '5',
  }
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => sse(`答案 ${++answerSeq}`))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('server-side quota', () => {
  it.each([true, false])('额度用尽后返回 402 且不再调用上游（stream=%s）', async (stream) => {
    if (!stream) {
      fetchMock.mockImplementation(async () =>
        Response.json({ choices: [{ message: { content: `答案 ${++answerSeq}` } }] }),
      )
    }
    for (let i = 0; i < 3; i++) expect(await identify(DEVICE, undefined, stream)).toBe(200)
    const res = await post('/', { imageDataUrl: IMAGE, stream, deviceId: DEVICE })
    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ code: 'QUOTA_EXHAUSTED' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('不断更换设备 ID（或不带 ID）受同一 IP 每日上限约束，次日恢复', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T10:00:00Z'), toFake: ['Date'] })
    for (let i = 0; i < 5; i++) {
      expect(await identify(i % 2 ? undefined : crypto.randomUUID(), ip)).toBe(200)
    }
    expect(await identify(crypto.randomUUID(), ip)).toBe(402)
    expect(await identify(undefined, ip)).toBe(402)
    vi.setSystemTime(new Date('2026-01-02T10:00:00Z'))
    expect(await identify(crypto.randomUUID(), ip)).toBe(200)
  })

  it('并发请求不能超支', async () => {
    const statuses = await Promise.all(Array.from({ length: 8 }, () => identify(DEVICE)))
    expect(statuses.filter((s) => s === 200)).toHaveLength(3)
    expect(statuses.filter((s) => s === 402)).toHaveLength(5)
  })

  it('失败、空答案、重复答案不扣额度', async () => {
    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 500 }))
    expect(await identify(DEVICE)).toBe(500)
    fetchMock.mockImplementationOnce(async () => sse(''))
    expect(await identify(DEVICE)).toBe(502)
    fetchMock.mockImplementation(async () => sse('同一个水杯'))
    for (let i = 0; i < 6; i++) expect(await identify(DEVICE)).toBe(200)
    fetchMock.mockImplementation(async () => sse(`答案 ${++answerSeq}`))
    expect(await identify(DEVICE)).toBe(200)
    expect(await identify(DEVICE)).toBe(200)
    expect(await identify(DEVICE)).toBe(402)
  })

  it('读到一半断开仍然计费', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await post('/', { imageDataUrl: IMAGE, stream: true, deviceId: DEVICE })
      expect(res.status).toBe(200)
      await res.body!.cancel()
    }
    expect(await identify(DEVICE)).toBe(402)
  })

  it('额度存储缺失或故障时拒绝服务', async () => {
    env.QUOTA = undefined
    expect(await identify(DEVICE)).toBe(503)
    env.QUOTA = {
      idFromName: (n: string) => n,
      get: () => ({ fetch: async () => { throw new Error('down') } }),
    }
    expect(await identify(DEVICE)).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('POST /activate', () => {
  it('正确激活码只解锁该设备，且不受两种上限约束', async () => {
    for (let i = 0; i < 3; i++) await identify(DEVICE)
    expect(await identify(DEVICE)).toBe(402)
    expect((await post('/activate', { code: ' good-code ', deviceId: DEVICE })).status).toBe(200)
    for (let i = 0; i < 8; i++) expect(await identify(DEVICE, ip)).toBe(200)

    const other = crypto.randomUUID()
    for (let i = 0; i < 3; i++) expect(await identify(other)).toBe(200)
    expect(await identify(other)).toBe(402)
  })

  it('错误码、旧格式码被拒绝；未配置码表时一律不通过', async () => {
    for (const code of ['NOPE', 'CY123S1X']) {
      expect((await post('/activate', { code, deviceId: DEVICE })).status).toBe(403)
    }
    expect((await post('/activate', { code: 'GOOD-CODE' })).status).toBe(400)
    env.ACTIVATION_CODES = ''
    expect((await post('/activate', { code: 'CY123S1X', deviceId: DEVICE })).status).toBe(503)
  })

  it('同一 IP 每日失败 20 次后锁定，跨实例生效', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    for (let i = 0; i < 20; i++) {
      // Step past the per-minute limiter without crossing into the next day.
      if (i % 10 === 0) vi.setSystemTime(new Date(`2026-03-01T10:${i + 10}:00Z`))
      expect((await post('/activate', { code: 'NOPE', deviceId: DEVICE })).status).toBe(403)
    }
    vi.setSystemTime(new Date('2026-03-01T11:00:00Z'))
    expect((await post('/activate', { code: 'GOOD-CODE', deviceId: DEVICE })).status).toBe(429)
  })
})

describe('ipBucket', () => {
  it('IPv6 按 /64 归并，IPv4 原样', () => {
    expect(ipBucket('203.0.113.7')).toBe('203.0.113.7')
    expect(ipBucket('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2')
    expect(ipBucket('2001:0DB8:1:2::9')).toBe('2001:db8:1:2')
    expect(ipBucket('2001:db8::1')).toBe('2001:db8:0:0')
  })
})

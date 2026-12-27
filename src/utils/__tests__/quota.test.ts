import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.fn()
let store: Record<string, string>

// The device id is cached per module instance, so each test loads a fresh one.
async function load() {
  vi.resetModules()
  return import('../quota')
}

beforeEach(() => {
  store = {}
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => {
      store[k] = v
    },
  })
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})

afterEach(() => vi.unstubAllGlobals())

describe('getDeviceId', () => {
  it('persists one id across page loads', async () => {
    const first = (await load()).getDeviceId()
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect((await load()).getDeviceId()).toBe(first)
  })

  it('stays stable within a page load when storage is blocked', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked') },
      setItem: () => { throw new Error('blocked') },
    })
    const { getDeviceId } = await load()
    expect(getDeviceId()).toBe(getDeviceId())
  })
})

describe('activateWithCode', () => {
  it('sends the normalized code and device id to the Worker', async () => {
    fetchMock.mockResolvedValue(Response.json({ ok: true }))
    const { activateWithCode, getDeviceId } = await load()
    expect(await activateWithCode(' good-code ')).toEqual({ ok: true })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toMatch(/\/activate$/)
    expect(JSON.parse(init.body)).toEqual({ code: 'GOOD-CODE', deviceId: getDeviceId() })
  })

  it('never unlocks locally: a legacy-format code fails when the server is down', async () => {
    fetchMock.mockRejectedValue(new TypeError('network'))
    const { activateWithCode } = await load()
    expect(await activateWithCode('CY123S1X')).toEqual({ ok: false, offline: true })
  })

  it.each([
    [403, { ok: false }],
    [429, { ok: false, rateLimited: true }],
    [404, { ok: false, offline: true }],
    [503, { ok: false, offline: true }],
  ])('maps HTTP %i', async (status, expected) => {
    fetchMock.mockResolvedValue(Response.json({ ok: false }, { status }))
    const { activateWithCode } = await load()
    expect(await activateWithCode('X')).toEqual(expected)
  })

  it('rejects empty input without a request', async () => {
    const { activateWithCode } = await load()
    expect(await activateWithCode('  ')).toEqual({ ok: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

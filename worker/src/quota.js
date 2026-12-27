// Server-side quota & activation state. The browser only holds a random device
// id; how much it has used and whether it is unlocked live here.
//
// Two counters guard the free tier:
//   device:<uuid>  FREE_QUOTA recognitions, lifetime
//   ip:<address>   FREE_IP_DAILY_LIMIT recognitions per UTC day, so that wiping
//                  localStorage for a fresh device id does not reset the quota
// Unlocked devices skip both.

const DAY_MS = 24 * 60 * 60 * 1000
const DEVICE_ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MAX_ACTIVATION_FAILURES_PER_DAY = 20

/**
 * Durable Object holding one counter. Requests to one object are serialized
 * around storage access, so parallel requests cannot overspend the quota.
 */
export class QuotaCounter {
  constructor(state) {
    this.storage = state.storage
  }

  async fetch(request) {
    const { op, limit, day, sig } = await request.json()
    let s = (await this.storage.get('state')) ?? { count: 0, failures: 0 }
    if (day && s.day !== day) {
      s = { count: 0, failures: 0, day }
      // Daily (per-IP) records are not kept around once they are meaningless.
      if (op !== 'read') await this.storage.setAlarm(Date.now() + 2 * DAY_MS)
    }

    let ok = true
    switch (op) {
      case 'read':
        return Response.json({ ok, ...s })
      case 'charge':
        if (s.pro) break
        ok = s.count < limit
        if (ok) s.count += 1
        break
      case 'refund':
        s.count = Math.max(0, s.count - 1)
        break
      case 'settle':
        // Same answer as last time → not a new result; report it as unbilled.
        ok = s.sig !== sig
        if (!ok) s.count = Math.max(0, s.count - 1)
        s.sig = sig
        break
      case 'unlock':
        s.pro = true
        break
      case 'fail':
        s.failures += 1
        break
      default:
        return Response.json({ ok: false }, { status: 400 })
    }
    await this.storage.put('state', s)
    return Response.json({ ok, ...s })
  }

  async alarm() {
    await this.storage.deleteAll()
  }
}

async function call(env, name, payload) {
  const stub = env.QUOTA.get(env.QUOTA.idFromName(name))
  const res = await stub.fetch('https://quota/', { method: 'POST', body: JSON.stringify(payload) })
  if (!res.ok) throw new Error(`quota store error ${res.status}`)
  return res.json()
}

function intVar(value, fallback) {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

// One IPv6 customer controls a whole /64, so count the prefix, not the address.
export function ipBucket(ip) {
  if (!ip.includes(':')) return ip
  const [head, tail] = ip.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length)
  return left
    .concat(Array(gap).fill('0'), right)
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, '').toLowerCase())
    .join(':')
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Quota operations for the caller of `request`. */
export function quotaFor(env, request, deviceId) {
  const day = new Date().toISOString().slice(0, 10)
  const ipName = `ip:${ipBucket(request.headers.get('cf-connecting-ip') || 'unknown')}`
  // Pages loaded before this change send no id: only the IP budget applies.
  const deviceName =
    typeof deviceId === 'string' && DEVICE_ID_RE.test(deviceId)
      ? `device:${deviceId.toLowerCase()}`
      : null
  const deviceLimit = intVar(env.FREE_QUOTA, 15)
  const ipLimit = intVar(env.FREE_IP_DAILY_LIMIT, 30)

  return {
    validDevice: deviceName !== null,

    /** Cheap pre-check, so exhausted callers never reach the paid upstream. */
    async hasBudget() {
      if (deviceName) {
        const device = await call(env, deviceName, { op: 'read' })
        if (device.pro) return true
        if (device.count >= deviceLimit) return false
      }
      return (await call(env, ipName, { op: 'read', day })).count < ipLimit
    },

    /** Atomically spend one recognition; false when none is left. */
    async charge() {
      if (deviceName) {
        const device = await call(env, deviceName, { op: 'charge', limit: deviceLimit })
        if (device.pro) return true
        if (!device.ok) return false
      }
      if ((await call(env, ipName, { op: 'charge', limit: ipLimit, day })).ok) return true
      if (deviceName) await call(env, deviceName, { op: 'refund' })
      return false
    },

    /** Give the charge back when the answer merely repeats the previous one. */
    async settle(text) {
      if (!deviceName) return
      // Only a hash is stored; recognition results are never persisted.
      const sig = await sha256Hex(text.replace(/\s+/g, ' ').trim())
      const device = await call(env, deviceName, { op: 'settle', sig })
      if (!device.ok && !device.pro) await call(env, ipName, { op: 'refund', day })
    },

    async activationBlocked() {
      const ip = await call(env, ipName, { op: 'read', day })
      return ip.failures >= MAX_ACTIVATION_FAILURES_PER_DAY
    },
    recordActivationFailure: () => call(env, ipName, { op: 'fail', day }),
    unlock: () => call(env, deviceName, { op: 'unlock' }),
  }
}

/** Codes come only from the ACTIVATION_CODES secret; no list, no valid code. */
export function loadActivationCodes(env) {
  return new Set(
    String(env.ACTIVATION_CODES || '')
      .split(/[,;\n\r]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  )
}

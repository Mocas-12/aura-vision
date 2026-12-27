import { WORKER_BASE } from './config'

// The quota itself lives in the Worker (worker/src/quota.js). The browser only
// keeps a random id the server counts against; nothing stored here can unlock
// the app.
const DEVICE_KEY = 'aura-vision-device-id'

let memoryId: string | null = null

export function getDeviceId(): string {
  if (memoryId) return memoryId
  let id: string | null = null
  try {
    id = localStorage.getItem(DEVICE_KEY)
  } catch {
    // storage blocked: the id lives for this page load only
  }
  if (!id) {
    id = crypto.randomUUID()
    try {
      localStorage.setItem(DEVICE_KEY, id)
    } catch {
      // see above
    }
  }
  memoryId = id
  return id
}

type ActivationResult = { ok: boolean; offline?: boolean; rateLimited?: boolean }

/** Ask the server to unlock this device. There is no offline fallback. */
export async function activateWithCode(input: string): Promise<ActivationResult> {
  const code = (input || '').trim().toUpperCase()
  if (!code) return { ok: false }
  try {
    const res = await fetch(`${WORKER_BASE}/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceId: getDeviceId() }),
    })
    if (res.status === 429) return { ok: false, rateLimited: true }
    // 404: the deployed Worker predates /activate — not the code's fault.
    if (res.status === 404 || res.status >= 500) return { ok: false, offline: true }
    if (!res.ok) return { ok: false }
    const json = (await res.json().catch(() => null)) as { ok?: boolean } | null
    return { ok: json?.ok === true }
  } catch {
    return { ok: false, offline: true }
  }
}

import { QuotaCounter } from './quota.js'

/** In-memory stand-in for the QUOTA Durable Object namespace (tests only). */
export function fakeQuotaNamespace() {
  const objects = new Map<string, { fetch: (url: string, init: RequestInit) => Promise<Response> }>()
  return {
    idFromName: (name: string) => name,
    get(name: string) {
      let stub = objects.get(name)
      if (!stub) {
        const data = new Map<string, unknown>()
        const counter = new QuotaCounter({
          storage: {
            get: async (k: string) => structuredClone(data.get(k)),
            put: async (k: string, v: unknown) => void data.set(k, structuredClone(v)),
            setAlarm: async () => {},
            deleteAll: async () => data.clear(),
          },
        })
        // The runtime serializes requests around storage access; so does this.
        let tail: Promise<unknown> = Promise.resolve()
        stub = {
          fetch(url, init) {
            const run = tail.then(() => counter.fetch(new Request(url, init)))
            tail = run
            return run
          },
        }
        objects.set(name, stub)
      }
      return stub
    },
  }
}

// Single source of truth for external endpoints (overridable at build time).
const workerBase = (import.meta.env.VITE_WORKER_BASE as string | undefined)?.replace(/\/+$/, '')

export const WORKER_BASE = workerBase || 'https://square-bread-b238.a18577y.workers.dev'

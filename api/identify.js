const https = require('https')
const { applyCors, checkRateLimit, sendJson, readJsonBody } = require('./_util.js')
const { SYSTEM_PROMPT, DEFAULT_PROMPT } = require('./_prompts.js')

const NVIDIA_HOST = 'integrate.api.nvidia.com'
const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 8000

// Both are real vision models on NVIDIA NIM; the 90B variant is the 404 fallback.
const MODEL_CHAIN = [
  process.env.NVIDIA_VISION_MODEL || 'meta/llama-3.2-11b-vision-instruct',
  'meta/llama-3.2-90b-vision-instruct',
]

// Client prompts are honored but sanitized: plain text, bounded length.
function sanitizePrompt(input) {
  const text = typeof input === 'string' ? input.replace(/\s+/g, ' ').trim() : ''
  if (text.length < 5 || text.length > 500) return DEFAULT_PROMPT
  return text
}

function buildPayload(model, base64, prompt, stream) {
  return JSON.stringify({
    model,
    max_tokens: 1024,
    stream,
    temperature: 0.2,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + base64 } },
          { type: 'text', text: prompt },
        ],
      },
    ],
  })
}

function callNvidia(model, base64, prompt) {
  const body = buildPayload(model, base64, prompt, false)
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: NVIDIA_HOST,
        port: 443,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + process.env.NVIDIA_API_KEY,
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (d) => chunks.push(d))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8')
          let parsed
          try {
            parsed = JSON.parse(text)
          } catch (e) {
            parsed = { raw: text }
          }
          resolve({ status: res.statusCode || 500, parsed })
        })
      }
    )
    req.setTimeout(UPSTREAM_TIMEOUT_MS, () => req.destroy(new Error('upstream timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

// Streaming variant: resolves with response headers plus the raw SSE stream;
// the caller pipes it through to the client untouched.
function callNvidiaStream(model, base64, prompt) {
  const body = buildPayload(model, base64, prompt, true)
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: NVIDIA_HOST,
        port: 443,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: 'Bearer ' + process.env.NVIDIA_API_KEY,
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (up) => resolve({ status: up.statusCode || 500, stream: up })
    )
    req.setTimeout(UPSTREAM_TIMEOUT_MS, () => req.destroy(new Error('upstream timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

function extractContent(parsed) {
  const choices = parsed && Array.isArray(parsed.choices) ? parsed.choices : []
  for (const choice of choices) {
    const content = choice && choice.message && choice.message.content
    if (typeof content === 'string' && content.trim()) return content
    if (Array.isArray(content) && content.some((p) => p && p.text)) return content
  }
  return null
}

module.exports = async function (req, res) {
  applyCors(req, res)
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    res.end('')
    return
  }
  if (req.method === 'GET') {
    sendJson(res, 200, { ok: true, method: 'GET' })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed' })
    return
  }

  // This backup route cannot see the Worker's quota store, so leaving it open
  // would hand out unlimited free recognitions. Enable it only deliberately.
  if (process.env.BACKUP_IDENTIFY_ENABLED !== 'true') {
    sendJson(res, 503, { error: 'Backup identify route is disabled' })
    return
  }

  const apiKey = process.env.NVIDIA_API_KEY
  if (!apiKey) {
    sendJson(res, 500, { error: 'Missing NVIDIA_API_KEY' })
    return
  }

  const limit = checkRateLimit(req, { max: 10, windowMs: 60 * 1000 })
  if (limit.limited) {
    res.setHeader('Retry-After', String(limit.retryAfterSec))
    sendJson(res, 429, { error: 'Too many requests, please retry later' })
    return
  }

  let input
  try {
    // Body cap sits above the ~6.3MB base64 envelope of a 4.5MB image so the
    // image-size check below can produce its specific error message.
    input = await readJsonBody(req, { maxBytes: 8 * 1024 * 1024 })
  } catch (e) {
    sendJson(res, e.status || 400, { error: e.message })
    return
  }

  const raw = String(input?.imageDataUrl || input?.base64 || input?.image || '')
  const base64 = raw.replace(/^data:[^;]+;base64,/i, '').replace(/\s/g, '')
  if (!base64) {
    sendJson(res, 400, { error: 'Missing image base64' })
    return
  }
  const approxBytes = Math.floor(base64.length * 3 / 4)
  if (approxBytes > MAX_IMAGE_BYTES) {
    sendJson(res, 413, { error: 'Image too large, please compress before upload', approxBytes })
    return
  }

  const prompt = sanitizePrompt(input?.prompt)

  if (input?.stream === true) {
    for (const model of MODEL_CHAIN) {
      let result
      try {
        result = await callNvidiaStream(model, base64, prompt)
      } catch (e) {
        sendJson(res, 502, { error: 'NVIDIA request failed', message: String((e && e.message) || e) })
        return
      }
      if (result.status === 404) {
        result.stream.resume() // drain and try the next model in the chain
        continue
      }
      if (result.status >= 400) {
        sendJson(res, result.status, { error: 'NVIDIA request failed', status: result.status })
        return
      }
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache')
      result.stream.on('data', (chunk) => res.write(chunk))
      result.stream.on('end', () => res.end())
      result.stream.on('error', () => {
        try { res.end() } catch { void 0 }
      })
      // Stop burning upstream tokens when the client disconnects mid-stream.
      res.on('close', () => {
        try { result.stream.destroy() } catch { void 0 }
      })
      return
    }
    sendJson(res, 404, { error: 'No available vision model' })
    return
  }

  let lastStatus = 502
  for (const model of MODEL_CHAIN) {
    let result
    try {
      result = await callNvidia(model, base64, prompt)
    } catch (e) {
      sendJson(res, 502, { error: 'NVIDIA request failed', message: String((e && e.message) || e) })
      return
    }
    if (result.status === 404) {
      lastStatus = 404
      continue // try next model in the chain
    }
    if (result.status >= 400) {
      sendJson(res, result.status, { error: 'NVIDIA request failed', status: result.status })
      return
    }
    if (!extractContent(result.parsed)) {
      sendJson(res, 502, { error: 'AI 返回内容为空', model_used: model })
      return
    }
    sendJson(res, 200, result.parsed)
    return
  }
  sendJson(res, lastStatus === 404 ? 404 : 502, { error: 'No available vision model' })
}

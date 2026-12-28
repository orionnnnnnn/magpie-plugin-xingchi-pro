// Inspect Responses SSE without reserializing the data or holding the whole stream.
import { parseTurnFeedback } from "./turn-limits.mjs"
import { ToolProgress } from "./tool-progress.mjs"

const MAX_PREFIX_BYTES = 64 * 1024
const MAX_EVENT_CHARS = 1024 * 1024
const controls = new Set(["ping", "keepalive", "response.queued", "response.created", "response.in_progress"])
const failures = new Set(["response.failed", "error", "response.incomplete", "response.cancelled", "response.canceled"])
export function isEventStream(type) {
  return type?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream"
}

class Scanner {
  decoder = new TextDecoder()
  partial = ""
  data = []
  size = 0
  event = ""
  over = false
  skipLF = false
  started = false
  ended = false
  feedback
  errorCode

  constructor(guard, onResult) {
    this.guard = guard
    this.onResult = onResult
  }

  finish(success) {
    if (this.ended) return
    this.ended = true
    this.guard.stop()
    this.partial = ""
    this.data = []
    this.onResult?.(success)
  }

  uncertain() {
    // Do not retry or impose a local timeout across an opaque event.
    this.started = true
    this.guard.stop()
  }

  dispatch() {
    const name = this.event
    this.event = ""
    if (!this.data.length) return
    const raw = this.data.join(String.fromCharCode(10))
    this.data = []
    if (raw.trim() === "[DONE]") { this.finish(!this.guard.open); return }
    if (!raw.trim()) return
    let payload
    try { payload = JSON.parse(raw) } catch { this.uncertain(); return }
    const type = payload?.type ?? name
    if (typeof type !== "string" || !type) { this.uncertain(); return }
    // A lifecycle frame can already contain committed output even before the
    // corresponding item events. Do not retry a response with such a snapshot.
    if (payload?.response?.output?.length || payload?.output?.length) {
      this.started = true
      this.guard.stop()
    }
    if (failures.has(type)) {
      if (type === "response.failed" || type === "error") {
        const error = payload?.response?.error ?? payload?.error ?? payload
        if (typeof error?.code === "string") this.errorCode = error.code
        this.feedback = parseTurnFeedback(payload)
      }
      this.finish(false)
      return
    }
    if (type === "response.completed" || type === "response.done") {
      const res = payload?.response
      this.finish(!this.guard.open && !res?.error && (!res?.status || res.status === "completed"))
      return
    }
    if (controls.has(type)) return
    const item = payload?.item
    if (type === "response.output_item.added" && item?.type === "message" &&
        Array.isArray(item.content) && !item.content.length) return
    this.started = true
    this.guard.observe(type, payload)
  }

  line(value) {
    if (!value) {
      if (!this.over) this.dispatch()
      this.size = 0
      this.data = []
      this.event = ""
      this.over = false
      return
    }
    if (this.over || value.startsWith(":")) return
    this.size += value.length + 1
    if (this.size > MAX_EVENT_CHARS) { this.discard(); return }
    if (value.startsWith("data:")) this.data.push(value.slice(value[5] === " " ? 6 : 5))
    else if (value === "data") this.data.push("")
    else if (value.startsWith("event:")) this.event = value.slice(6).trim()
  }

  discard() {
    this.uncertain()
    this.over = true
    this.data = []
    this.event = ""
  }

  push(chunk, final = false) {
    if (this.ended) return
    const s = this.decoder.decode(chunk, { stream: !final })
    let start = 0
    // CR, LF and CRLF may be mixed or split over arbitrary byte boundaries.
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (this.skipLF) {
        this.skipLF = false
        if (c === 10) { start = i + 1; continue }
      }
      if (c !== 10 && c !== 13) continue
      this.skipLF = c === 13
      this.line(this.partial + s.slice(start, i))
      this.partial = ""
      start = i + 1
      if (this.ended) return
    }
    if (start < s.length) {
      if (this.over || this.partial.length + s.length - start > MAX_EVENT_CHARS) {
        if (!this.over) this.discard()
        this.partial = "!"
      } else this.partial += s.slice(start)
    }
    if (final) {
      if (this.partial) this.line(this.partial)
      this.line("")
      this.finish(false)
    }
  }
}

export async function inspectStreamTurnLimit(response, onFeedback, {
  peek = true, startupTimeoutMs = 1000, idleMs = 0, onResult, signal,
} = {}) {
  if (!response?.body || !isEventStream(response.headers.get("content-type"))) return { response }
  const reader = response.body.getReader()
  const guard = new ToolProgress(idleMs)
  const scanner = new Scanner(guard, onResult)
  const prefix = []
  let pending, finished = false, observed = false, closed = false, bytes = 0, sink

  function release() {
    signal?.removeEventListener("abort", onAbort)
    guard.stop()
    try { reader.releaseLock() } catch {}
  }
  function cancel(reason, error = false) {
    if (closed) return
    closed = true
    scanner.finish(false)
    if (error) sink?.error(reason)
    // Some upstream cancel hooks never settle. Terminate the local wait first.
    void reader.cancel(reason).catch(() => {})
    release()
  }
  function onAbort() {
    cancel(signal.reason ?? new DOMException("Aborted", "AbortError"), true)
  }
  function onIdle() {
    if (closed || scanner.ended || !guard.open) return
    const error = new Error("xingchi_tool_input_stalled: no tool input progress for " + idleMs + " ms")
    error.code = "xingchi_tool_input_stalled"
    cancel(error, true)
  }
  async function remember() {
    if (observed || scanner.feedback === undefined) return
    observed = true
    try { await onFeedback?.(scanner.feedback) } catch {}
  }

  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    signal?.throwIfAborted()
    if (peek) {
      const deadline = performance.now() + startupTimeoutMs
      while (!scanner.started && !scanner.ended && bytes < MAX_PREFIX_BYTES) {
        const remaining = deadline - performance.now()
        if (remaining <= 0) break
        pending = reader.read()
        let timer
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), remaining) })
        let chunk
        try { chunk = await Promise.race([pending, timeout]) } finally { clearTimeout(timer) }
        signal?.throwIfAborted()
        if (chunk === null) break
        pending = undefined
        if (chunk.done) {
          finished = true
          scanner.push(undefined, true)
          break
        }
        const inspected = chunk.value.subarray(0, MAX_PREFIX_BYTES - bytes)
        const remainder = chunk.value.subarray(inspected.byteLength)
        prefix.push(inspected)
        bytes += inspected.byteLength
        scanner.push(inspected)
        if (remainder.byteLength) pending = Promise.resolve({ done: false, value: remainder })
      }
    }
    const feedback = peek && !scanner.started ? scanner.feedback : undefined
    const errorCode = peek && !scanner.started ? scanner.errorCode : undefined
    if (feedback !== undefined) observed = true
    else if (scanner.feedback !== undefined) await remember()
    signal?.throwIfAborted()
    let index = 0
    const body = new ReadableStream({
      start(controller) { sink = controller },
      async pull(controller) {
        if (closed) return
        try {
          if (index < prefix.length) {
            const value = prefix[index]
            prefix[index++] = undefined
            controller.enqueue(value)
            return
          }
          if (!finished) {
            guard.arm(onIdle)
            if (closed) return
            const next = pending ?? reader.read()
            pending = undefined
            const chunk = await next
            guard.disarm()
            if (closed) return
            scanner.push(chunk.value, chunk.done)
            if (scanner.feedback !== undefined && !observed) await remember()
            if (closed) return
            if (!chunk.done) {
              controller.enqueue(chunk.value)
              return
            }
          }
          closed = true
          release()
          controller.close()
        } catch (error) { cancel(error, true) }
      },
      cancel(reason) { cancel(reason) },
    })
    const wrapped = new Response(body, {
      status: response.status, statusText: response.statusText, headers: response.headers,
    })
    for (const name of ["url", "redirected", "type"]) {
      Object.defineProperty(wrapped, name, { value: response[name] })
    }
    return { response: wrapped, feedback, errorCode }
  } catch (error) {
    cancel(error)
    throw error
  }
}

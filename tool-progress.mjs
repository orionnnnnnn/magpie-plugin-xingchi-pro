// Only a model writing the input to a client-side tool can arm this watchdog.
// Count elapsed upstream demand, never downstream backpressure or tool runtime.
export const DEFAULT_TOOL_IDLE_SECONDS = 90
export function toolIdleMs(value) {
  if (value === 0) return 0
  return 1000 * (Number.isInteger(value) && value >= 1 && value <= 3600
    ? value : DEFAULT_TOOL_IDLE_SECONDS)
}

const localTool = new Set(["custom_tool_call", "function_call"])
const argumentDelta = new Set(["response.custom_tool_call_input.delta", "response.function_call_arguments.delta"])
const argumentDone = new Set(["response.custom_tool_call_input.done", "response.function_call_arguments.done"])

export class ToolProgress {
  constructor(timeout) {
    this.timeout = timeout
    this.remaining = timeout
    this.open = false
    this.disabled = !timeout
    this.timer = undefined
    this.last = ""
    this.repeats = 0
    this.argumentsDone = false
  }

  stop() {
    this.disabled = true
    this.open = false
    this.last = ""
    this.disarm()
  }

  progress() {
    this.remaining = this.timeout
  }

  observe(type, payload) {
    if (this.disabled) return
    const item = payload?.item
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const kind = item?.type
      const done = type === "response.output_item.done" || item?.status === "completed"
      if (localTool.has(kind) && !done) {
        if (!this.open) this.progress()
        this.open = true
        return
      }
      // After a tool may have been handed to the caller, never cause a replay.
      // Hosted tools and unknown items also have execution semantics we don't own.
      if (kind !== "message" && kind !== "reasoning") this.stop()
      return
    }
    if (!this.open) return
    if (argumentDone.has(type)) {
      if (!this.argumentsDone) this.progress()
      this.argumentsDone = true
      return
    }
    if (type === "response.output_text.delta" || type === "response.reasoning_text.delta" ||
        type === "response.reasoning_summary_text.delta") {
      if (typeof payload?.delta === "string" && payload.delta.trim()) this.progress()
      return
    }
    if (!argumentDelta.has(type)) return
    const delta = payload?.delta
    if (typeof delta !== "string" || !delta.trim()) return
    // A single repeated small fragment is allowed a generous initial run. No
    // text is persisted or logged. A changed fragment resumes normal tracking.
    if (delta.length <= 256 && delta === this.last) {
      if (++this.repeats >= 32) return
    } else {
      this.last = delta.length <= 256 ? delta : ""
      this.repeats = 0
    }
    this.progress()
  }

  arm(onIdle) {
    if (!this.open || this.disabled) return
    this.since = performance.now()
    if (this.remaining <= 0) { onIdle(); return }
    this.timer = setTimeout(onIdle, Math.ceil(this.remaining))
  }

  disarm() {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.remaining -= Math.max(0, performance.now() - this.since)
  }
}

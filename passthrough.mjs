// 1:1 透传与去 Magpie 痕迹辅助模块（对齐 Codex Desktop / Claude Code 直连抓包形态）

import { createHash } from "node:crypto"

export const GROUP_MARK = /-g(\d+)$/

export const ALLOWED_UA_TOKENS = new Set([
  "codex desktop",
  "codex_cli_rs",
  "claude-cli",
  "claude-code",
  "opencode",
  "omp",
  "pi",
  "cline",
  "cursor",
  "trae",
  "qoder",
  "minis",
  "zcode",
  "hermes",
  "hermes-agent",
  "workbuddy",
  "deepseek-harness",
  "kilo-code",
  "roo-code",
])

export const UA_PRESETS = {
  opencode: "opencode/2.5.0",
  codex: "codex_cli_rs/0.180.0",
  claude: "claude-cli/2.1.327 (external, cli)",
  deepseek: "deepseek-harness/0.4.4",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/18.22.2",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

export const DEFAULT_UA = UA_PRESETS.opencode
export const CODEX_FALLBACK_UA = UA_PRESETS.codex

export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const CLAUDE_CODE_IDENTITY_PATTERN =
  /You are Claude Code, Anthropic's official CLI for Claude|built on Anthropic's Claude Agent SDK/

export const CODEX_CLI_ORIGINATOR = "codex_cli_rs"
export const CODEX_CLI_CLIENT_TYPE = "cli"

// 模拟 Codex 时只保留原生 Codex 请求头；其余客户端（Claude Code / OpenCode 等）的头一律清掉。
const CODEX_NATIVE_HEADER_NAMES = new Set([
  "accept",
  "authorization",
  "content-type",
  "openai-beta",
  "originator",
  "session-id",
  "thread-id",
  "user-agent",
  "x-client-request-id",
])

// 模拟 Codex 时只保留原生 Codex 的 Responses 请求体字段。
const CODEX_NATIVE_BODY_FIELDS = new Set([
  "client_metadata",
  "include",
  "input",
  "instructions",
  "model",
  "parallel_tool_calls",
  "prompt_cache_key",
  "reasoning",
  "service_tier",
  "store",
  "stream",
  "text",
  "tool_choice",
  "tools",
])

function isCodexNativeHeaderName(name) {
  const lower = String(name).toLowerCase()
  return (
    CODEX_NATIVE_HEADER_NAMES.has(lower) ||
    lower.startsWith("x-codex-") ||
    lower.startsWith("x-openai-")
  )
}

function isCodexClientMetadataKey(key) {
  const lower = String(key).toLowerCase()
  return (
    lower === "originator" ||
    lower === "session_id" ||
    lower === "thread_id" ||
    lower.startsWith("x-codex-")
  )
}

export function retainOnlyCodexNativeHeaders(headers) {
  for (const name of [...headers.keys()]) {
    if (!isCodexNativeHeaderName(name)) headers.delete(name)
  }
  return headers
}

export function retainOnlyCodexNativeBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.input)) return body
  let changed = false
  const next = {}
  for (const [key, value] of Object.entries(body)) {
    if (!CODEX_NATIVE_BODY_FIELDS.has(key)) {
      changed = true
      continue
    }
    next[key] = value
  }
  if (
    next.client_metadata &&
    typeof next.client_metadata === "object" &&
    !Array.isArray(next.client_metadata)
  ) {
    const meta = {}
    let metaChanged = false
    for (const [key, value] of Object.entries(next.client_metadata)) {
      if (isCodexClientMetadataKey(key)) meta[key] = value
      else metaChanged = true
    }
    if (metaChanged) {
      next.client_metadata = meta
      changed = true
    }
  }
  return changed ? next : body
}

export function uaToken(ua) {
  if (!ua || typeof ua !== "string") return null
  const slash = ua.indexOf("/")
  if (slash <= 0) return null
  return ua.slice(0, slash).trim().toLowerCase()
}

export function resolveUserAgent(option) {
  if (!option) return null
  const preset = UA_PRESETS[String(option).trim().toLowerCase()]
  if (preset) return preset
  return uaToken(option) ? String(option).trim() : null
}

export function pickPanelUserAgent(override) {
  if (override && uaToken(override)) return override
  return DEFAULT_UA
}

export function isClaudeModel(id) {
  return typeof id === "string" && id.toLowerCase().startsWith("claude-")
}

export function requiresCodexClient(model) {
  const id = String(model ?? "")
    .trim()
    .replace(/^[^/]+\//, "")
    .replace(GROUP_MARK, "")
    .toLowerCase()
  return id.startsWith("gpt-") || id.startsWith("codex-")
}

export function isCodexUserAgent(ua) {
  if (!ua || typeof ua !== "string") return false
  return /^(?:codex desktop|codex_cli_rs)\//i.test(ua.trim())
}

export function isClaudeUserAgent(ua) {
  if (!ua || typeof ua !== "string") return false
  return /^claude-(?:cli|code)\//i.test(ua.trim())
}

export function isNativeCodexRequest(headers, parsedBody) {
  if (headers) {
    if (isCodexUserAgent(headers.get("user-agent"))) return true
    if (/codex/i.test(headers.get("originator") ?? "")) return true
    for (const [k] of headers.entries()) {
      const lower = k.toLowerCase()
      if (lower.startsWith("x-codex-") || lower === "thread-id") return true
    }
  }
  const metaOriginator = parsedBody?.client_metadata?.originator
  if (typeof metaOriginator === "string" && /codex/i.test(metaOriginator)) return true
  if (parsedBody?.client_metadata && typeof parsedBody.client_metadata === "object") {
    if ("x-codex-turn-metadata" in parsedBody.client_metadata) return true
  }
  return false
}

export function isNativeClaudeRequest(headers) {
  if (!headers) return false
  if (isClaudeUserAgent(headers.get("user-agent"))) return true
  if (headers.get("x-app")?.toLowerCase() === "cli") return true
  if (headers.has("anthropic-beta") && headers.has("x-stainless-lang")) return true
  return false
}

export function sameOriginAsBase(input, baseUrl) {
  try {
    const target = new URL(input?.url ?? String(input), String(baseUrl))
    const configured = new URL(String(baseUrl))
    return target.origin === configured.origin
  } catch {
    return false
  }
}

export function stripGroupMark(model) {
  if (typeof model !== "string") return model
  return model.replace(GROUP_MARK, "")
}

export function extractGroupMark(model) {
  if (typeof model !== "string") return null
  const match = GROUP_MARK.exec(model)
  if (!match) return null
  return { raw: model, group: match[1], clean: model.replace(GROUP_MARK, "") }
}

// 将带 Magpie 供应商前缀或分组后缀的模型名还原成上游模型名：
//   "xingchi-direct/gpt-6.3-astra" -> "gpt-6.3-astra"
//   "xingchiapi/gpt-6.3-astra-g4"  -> "gpt-6.3-astra"
export function normalizeMetadataModel(metaModel, upstreamModel, providerId) {
  if (typeof metaModel !== "string" || !metaModel) return metaModel
  const cleanUpstream = typeof upstreamModel === "string" ? stripGroupMark(upstreamModel) : ""
  const stripped = stripGroupMark(metaModel)

  const slash = stripped.indexOf("/")
  if (slash > 0) {
    const prefix = stripped.slice(0, slash)
    const rest = stripped.slice(slash + 1)
    if (
      (cleanUpstream && rest === cleanUpstream) ||
      (providerId && prefix === providerId) ||
      prefix === "xingchi" ||
      prefix === "xingchiapi" ||
      prefix === "xingchi-direct" ||
      prefix === "xingchi-pro"
    ) {
      return rest
    }
  }
  return stripped
}

// 清理 x-codex-turn-metadata（JSON 字符串）里泄露的 Magpie provider 前缀。
export function cleanCodexTurnMetadata(raw, upstreamModel, providerId) {
  if (typeof raw !== "string" || !raw.trim()) return raw
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.model !== "string") return raw
  const cleaned = normalizeMetadataModel(parsed.model, upstreamModel, providerId)
  if (cleaned === parsed.model) return raw
  return JSON.stringify({ ...parsed, model: cleaned })
}

// 在尽量不动任何无关字节的前提下，清理透传请求体里的：
//   1) 顶层 model 的分组后缀（如 gpt-6.3-astra-g4 -> gpt-6.3-astra）
//   2) client_metadata["x-codex-turn-metadata"] 中带供应商前缀的 model
// 若均无需改动，changed 为 false，调用方可直接发送原始 body 字节。
export function cleanPassthroughBodyText(text, { parsed, upstreamModel, groupMarkRaw, providerId } = {}) {
  let out = text
  let changed = false

  if (groupMarkRaw && upstreamModel && groupMarkRaw !== upstreamModel) {
    const encodedRaw = JSON.stringify(groupMarkRaw)
    const encodedClean = JSON.stringify(upstreamModel)
    const modelPattern = new RegExp(`("model"\\s*:\\s*)${escapeRegExp(encodedRaw)}`)
    if (modelPattern.test(out)) {
      out = out.replace(modelPattern, `$1${encodedClean}`)
      changed = true
    } else if (parsed && typeof parsed === "object") {
      parsed = { ...parsed, model: upstreamModel }
      out = JSON.stringify(parsed)
      changed = true
    }
  }

  const rawMeta = parsed?.client_metadata?.["x-codex-turn-metadata"]
  if (typeof rawMeta === "string") {
    const cleanedMeta = cleanCodexTurnMetadata(rawMeta, upstreamModel, providerId)
    if (cleanedMeta !== rawMeta) {
      const encodedOld = JSON.stringify(rawMeta)
      const encodedNew = JSON.stringify(cleanedMeta)
      if (out.includes(encodedOld)) {
        out = out.replace(encodedOld, encodedNew)
      } else {
        const clone = JSON.parse(out)
        if (clone?.client_metadata && typeof clone.client_metadata === "object") {
          clone.client_metadata["x-codex-turn-metadata"] = cleanedMeta
        }
        out = JSON.stringify(clone)
      }
      changed = true
    }
  }

  return { text: out, changed }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// 当 responsesRootPath 开启时，将发往星驰的 /v1/responses 对齐为 /responses（与抓包 9160 一致），
// 同时保留原样 query（如 ?beta=true）。/v1/messages 等其他路径不动。
export function rewriteUpstreamUrl(input, { rootBaseUrl, responsesRootPath = true } = {}) {
  const raw = input?.url ?? String(input)
  if (!responsesRootPath || !rootBaseUrl) return raw
  try {
    const target = new URL(raw)
    const root = new URL(rootBaseUrl)
    if (target.origin !== root.origin) return raw
    if (target.pathname === "/v1/responses" || target.pathname === "/v1/responses/") {
      target.pathname = "/responses"
      return target.toString()
    }
  } catch {
    return raw
  }
  return raw
}

export function sessionIdFromHeaders(headers, parsedBody) {
  const fromHeader =
    headers?.get("session-id") ||
    headers?.get("thread-id") ||
    headers?.get("x-client-request-id") ||
    ""
  if (fromHeader.trim()) return fromHeader.trim()
  const fromBody =
    parsedBody?.client_metadata?.session_id ||
    parsedBody?.client_metadata?.thread_id ||
    parsedBody?.prompt_cache_key ||
    ""
  return typeof fromBody === "string" ? fromBody.trim() : ""
}

function uuidFromSeed(seed) {
  const hex = createHash("sha256").update(seed).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function codexInstallationId(seed) {
  return uuidFromSeed(`magpie-codex-installation:${seed ?? ""}`)
}

// 为非 Codex 客户端（Claude Code / OpenCode 等）生成一个跨轮稳定的会话标识。
export function deriveCodexSessionId(parsedBody) {
  if (!parsedBody || typeof parsedBody !== "object") return ""
  const items = Array.isArray(parsedBody.input)
    ? parsedBody.input
    : Array.isArray(parsedBody.messages)
      ? parsedBody.messages
      : []
  let firstUser = ""
  for (const item of items) {
    if (item && typeof item === "object" && item.role === "user") {
      firstUser = itemText(item)
      if (firstUser) break
    }
  }
  if (!firstUser) return ""
  return uuidFromSeed(`magpie-codex-session:${parsedBody.model ?? ""}:${firstUser}`)
}

export function codexTurnMetadataText({ sessionId, threadId, model, reasoningEffort, installationId } = {}) {
  if (!sessionId) return ""
  const meta = {
    ...(installationId ? { installation_id: installationId } : {}),
    session_id: sessionId,
    thread_id: threadId ?? sessionId,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    client_type: CODEX_CLI_CLIENT_TYPE,
  }
  return JSON.stringify(meta)
}

// 跨 Agent（Claude Code / OpenCode 等）调用 GPT/Codex 模型时，补齐 Codex CLI 原生请求头。
// 该函数只处理已清掉非 Codex 头的请求；原生 Codex 请求全程不经过这里。
export function applyCodexClientHeaders(headers, { sessionId, codexMeta } = {}) {
  headers.set("originator", CODEX_CLI_ORIGINATOR)
  if (!sessionId) return headers
  for (const name of ["session-id", "thread-id", "x-client-request-id"]) {
    if (!headers.has(name)) headers.set(name, sessionId)
  }
  if (!headers.has("x-codex-window-id")) headers.set("x-codex-window-id", `${sessionId}:0`)
  if (codexMeta && !headers.has("x-codex-turn-metadata")) {
    headers.set("x-codex-turn-metadata", codexMeta)
  }
  return headers
}

// 在 Responses 请求体里补齐 Codex CLI 的 client_metadata 身份字段。
// 该函数只处理已清掉非 Codex 字段的请求体；原生 Codex 请求全程不经过这里。
export function applyCodexClientMetadata(body, { sessionId, codexMeta } = {}) {
  if (!body || typeof body !== "object" || !Array.isArray(body.input) || !sessionId) return body
  let changed = false
  const next = { ...body }
  const existing =
    next.client_metadata &&
    typeof next.client_metadata === "object" &&
    !Array.isArray(next.client_metadata)
      ? next.client_metadata
      : null
  const clientMeta = existing ? { ...existing } : {}
  const setIfMissing = (key, value) => {
    if (clientMeta[key] !== undefined) return
    clientMeta[key] = value
    changed = true
  }
  if (clientMeta.originator !== CODEX_CLI_ORIGINATOR) {
    clientMeta.originator = CODEX_CLI_ORIGINATOR
    changed = true
  }
  setIfMissing("session_id", sessionId)
  setIfMissing("thread_id", sessionId)
  if (codexMeta) setIfMissing("x-codex-turn-metadata", codexMeta)
  setIfMissing("x-codex-window-id", `${sessionId}:0`)
  if (changed) next.client_metadata = clientMeta
  if (!next.prompt_cache_key) {
    next.prompt_cache_key = sessionId
    changed = true
  }
  return changed ? next : body
}

export function createTurnStateCache(maxEntries = 500) {
  const map = new Map()
  const makeScope = (origin, credential, sessionId) => {
    if (!origin || !credential || !sessionId) return ""
    const keyHash = createHash("sha256").update(credential).digest("hex").slice(0, 16)
    return `${origin}\0${keyHash}\0${sessionId}`
  }

  return {
    get(origin, credential, sessionId) {
      const scope = makeScope(origin, credential, sessionId)
      if (!scope || !map.has(scope)) return ""
      const value = map.get(scope)
      // LRU refresh
      map.delete(scope)
      map.set(scope, value)
      return value
    },
    set(origin, credential, sessionId, turnState) {
      const scope = makeScope(origin, credential, sessionId)
      const val = typeof turnState === "string" ? turnState.trim() : ""
      if (!scope || !val) return
      if (map.has(scope)) map.delete(scope)
      map.set(scope, val)
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value
        map.delete(oldest)
      }
    },
    clear() {
      map.clear()
    },
    get size() {
      return map.size
    },
  }
}

export function prepareDirectHeaders(
  inputHeaders,
  {
    credentialAllowed,
    key,
    claudeRequest,
    nativeCodex,
    nativeClaude,
    upstreamModel,
    providerId,
    userAgentOverride,
    cachedTurnState,
    simulateCodex = false,
    sessionId = "",
    codexMeta = "",
  },
) {
  const headers = new Headers(inputHeaders)

  // 1) 鉴权头：仅允许发往配置的同源上游
  if (credentialAllowed && key) {
    if (claudeRequest && headers.has("x-api-key")) {
      headers.set("x-api-key", key)
    } else if (claudeRequest && !headers.has("authorization")) {
      headers.set("x-api-key", key)
    } else {
      headers.set("authorization", `Bearer ${key}`)
    }
  } else if (!credentialAllowed) {
    headers.delete("authorization")
    headers.delete("x-api-key")
  }

  // 2) 去掉 Magpie 注入的 actor 标识，保留客户端原生值（如 local-image-extension）
  if (headers.get("x-openai-actor-authorization")?.trim().toLowerCase() === "magpie") {
    headers.delete("x-openai-actor-authorization")
  }

  // 3) 还原 x-codex-turn-metadata 里的模型名，去掉 provider 前缀
  const turnMeta = headers.get("x-codex-turn-metadata")
  if (turnMeta) {
    const cleaned = cleanCodexTurnMetadata(turnMeta, upstreamModel, providerId)
    if (cleaned !== turnMeta) headers.set("x-codex-turn-metadata", cleaned)
  }

  // 4) User-Agent 与身份：
  //    - 原生 Codex Desktop / Codex CLI / Claude Code 同协议请求一律原样保留，绝不覆写；
  //    - 跨 Agent 调用 GPT/Codex 模型（例如 Claude Code / OpenCode 调 gpt-6.3-astra）时，
  //      只保留原生 Codex 的头，补齐 Codex UA 以及 originator / session-id /
  //      thread-id / x-codex-window-id / x-codex-turn-metadata 等 Codex CLI 参数；
  //    - 其他非白名单客户端则补成 DEFAULT_UA。
  if (!nativeCodex && !nativeClaude) {
    if (simulateCodex) retainOnlyCodexNativeHeaders(headers)
    const currentUa = headers.get("user-agent")
    const token = uaToken(currentUa)
    if (simulateCodex) {
      headers.set("user-agent", CODEX_FALLBACK_UA)
    } else if (userAgentOverride) {
      headers.set("user-agent", userAgentOverride)
    } else if (requiresCodexClient(upstreamModel)) {
      headers.set("user-agent", CODEX_FALLBACK_UA)
    } else if (!token || !ALLOWED_UA_TOKENS.has(token)) {
      headers.set("user-agent", DEFAULT_UA)
    }
    if (simulateCodex) applyCodexClientHeaders(headers, { sessionId, codexMeta })
  }

  // 5) 若上游上次返回了 X-Codex-Turn-State 且本次客户端未带，补回以保持节点粘性
  if ((nativeCodex || simulateCodex) && cachedTurnState && !headers.has("x-codex-turn-state")) {
    headers.set("x-codex-turn-state", cachedTurnState)
  }

  return headers
}

// 仅给非原生 Claude 客户端在调 Claude 模型时补齐身份声明（真 Claude Code 已自带，原样不动）
export function withClaudeCodeIdentity(body) {
  const prepend = (value) => {
    if (typeof value === "string" && value) return `${CLAUDE_CODE_IDENTITY}\n\n${value}`
    if (Array.isArray(value)) return [{ type: "text", text: CLAUDE_CODE_IDENTITY }, ...value]
    return CLAUDE_CODE_IDENTITY
  }
  const field = "input" in body ? "instructions" : Array.isArray(body.messages) ? "system" : null
  if (!field || CLAUDE_CODE_IDENTITY_PATTERN.test(JSON.stringify(body[field] ?? ""))) return body
  return { ...body, [field]: prepend(body[field]) }
}

function itemText(item) {
  const content = item?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text ?? part?.input_text ?? ""))
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

// 极简兜底：仅当请求**不是**原生 Codex（例如 OpenCode / curl / 其他 Agent）调用 Responses 时使用。
// 原生 Codex Desktop / Codex CLI 绝不走这里。
export function normalizeFallbackResponsesBody(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return text
  }
  if (!body || typeof body !== "object" || !("input" in body)) return text

  let mutated = false
  if ("previous_response_id" in body) {
    delete body.previous_response_id
    mutated = true
  }
  if (body.store !== false) {
    body.store = false
    mutated = true
  }
  if (body.reasoning && typeof body.reasoning === "object") {
    const effort = String(body.reasoning.effort ?? "").toLowerCase()
    if (effort === "ultra") {
      body.reasoning = { ...body.reasoning, effort: "max" }
      mutated = true
    }
  }
  if (Array.isArray(body.input)) {
    const kept = []
    const systemParts = []
    for (const item of body.input) {
      const role = item && typeof item === "object" ? item.role : undefined
      // 保留 additional_tools 等非 message 项，只把纯 system/developer 文本消息提升
      if ((role === "system" || role === "developer") && (!item.type || item.type === "message")) {
        const t = itemText(item)
        if (t) systemParts.push(t)
        continue
      }
      kept.push(item)
    }
    if (systemParts.length) {
      if (kept.length) {
        body.input = kept
        body.instructions = [body.instructions, ...systemParts].filter(Boolean).join("\n\n")
      } else {
        body.input = [{ role: "user", content: [{ type: "input_text", text: systemParts.join("\n\n") }] }]
        delete body.instructions
      }
      mutated = true
    }
  }
  return mutated ? JSON.stringify(body) : text
}

const TRANSPORT_FAILURE_MARKERS = [
  "connection reset",
  "connection closed",
  "connection error",
  "socket hang up",
  "broken pipe",
  "econnreset",
  "econnaborted",
  "sendrequest",
]

export function isRetryableTransportError(error) {
  if (!error) return false
  if (["AbortError", "TimeoutError"].includes(error?.name)) return false
  const text = `${error?.cause?.code ?? ""} ${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase()
  return TRANSPORT_FAILURE_MARKERS.some((marker) => text.includes(marker))
}

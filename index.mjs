// magpie passthrough provider plugin: 星驰 Pro (api.xingchiapi.com)
//
// 设计目标：
// 1) 声明 passthrough: true，让 Magpie 网关将 Codex Desktop / Codex CLI / Claude Code 的
//    原始请求头、Query（含 ?beta=true）与原始请求体字节原样交给插件 fetch；
// 2) 对齐 CC Switch 直连抓包形态：
//    - OpenAI Responses 默认发往 https://api.xingchiapi.com/responses（不带 /v1）
//    - 保留 Codex Desktop/... 与 codex_cli_rs/... 原生 User-Agent 及全套 x-codex-* / originator 头
//    - 移除 x-openai-actor-authorization: magpie，还原 x-codex-turn-metadata 里的模型前缀
//    - 原生 Codex 请求按需整理历史，保留开头的 additional_tools、
//      developer 消息、client_metadata 与原始 reasoning 字段
//    - 按会话缓存并回传 X-Codex-Turn-State，维持上游节点粘性
// 3) 完整保留星驰的登录与附加能力：浏览器登录（CDP）、API Key、网页令牌、多分组 Key 路由、
//    余额/用量、专属额度、每日签到与周转盘抽奖/开盲盒。

import { setTimeout as delay } from "node:timers/promises"

import { openBrowserSession } from "./browser.mjs"
import { countResponsesModelTurns, packResponsesHistory } from "./history.mjs"
import { createTurnLimitCache, parseTurnFeedback, turnLimitScope } from "./turn-limits.mjs"
import { inspectStreamTurnLimit, isEventStream } from "./stream-limits.mjs"
import { toolIdleMs } from "./tool-progress.mjs"
import {
  applyCodexClientMetadata,
  cleanPassthroughBodyText,
  codexInstallationId,
  codexTurnMetadataText,
  createTurnStateCache,
  deriveCodexSessionId,
  extractGroupMark,
  isClaudeModel,
  isNativeClaudeRequest,
  isNativeCodexRequest,
  isRetryableTransportError,
  normalizeFallbackResponsesBody,
  pickPanelUserAgent,
  prepareDirectHeaders,
  requiresCodexClient,
  retainOnlyCodexNativeBody,
  resolveUserAgent,
  rewriteUpstreamUrl,
  sameOriginAsBase,
  sessionIdFromHeaders,
  stripGroupMark,
  withClaudeCodeIdentity,
} from "./passthrough.mjs"
import {
  PANEL_LOGIN,
  PANEL_SITE,
  apiKeyOf,
  collectGroupKeys,
  drainLottery,
  emailOf,
  ensureGroupKeys,
  groupCacheStore,
  groupUsable,
  listModelsForKey,
  panelBaseFrom,
  panelRequest,
  panelSucceeded,
  panelTokenOf,
  parseTokenInput,
  persistPanelSession,
  rateLabel,
  readGroupCache,
  readPanelBalances,
  readPanelUsageWindows,
  refreshPanelSession,
  refreshTokenOf,
  resolvePanelApiKey,
  saveGroupKeys,
  tickLottery,
  writeGroupCache,
} from "./panel.mjs"

const PROVIDER = "xingchi-pro"
const ROOT_BASE_URL = "https://api.xingchiapi.com"
const V1_BASE_URL = `${ROOT_BASE_URL}/v1`

// 兜底模型清单（登录后由 provider.models 拉实时清单覆盖）
const MODELS = {
  "gpt-6.3-astra": {
    name: "GPT-6.3 Astra",
    context: 1050000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "persistent"],
    serviceTiers: ["priority"],
  },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6": { name: "GPT-6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-sol": { name: "GPT-6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-luna": { name: "GPT-6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6": { name: "GPT-5.6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.5": { name: "GPT-5.5", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4": { name: "GPT-5.4", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4-mini": { name: "GPT-5.4 Mini", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.3-codex-spark": { name: "GPT-5.3 Codex Spark", context: 128000, output: 32000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.2": { name: "GPT-5.2", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "codex-auto-review": { name: "Codex Auto Review", context: 128000, output: 32768, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

const CLAUDE_MODELS = {
  "claude-opus-4-8": { name: "Claude Opus 4.8", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5": { name: "Claude Opus 5", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5-5": { name: "Claude Opus 5.5", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

function liveModelLimit(id) {
  const spec = CLAUDE_MODELS[id]
  return spec ? { context: spec.context, output: spec.output } : { context: 128000, output: 32768 }
}

function modelDisplayName(id, upstreamName) {
  const spec = MODELS[id] ?? CLAUDE_MODELS[id]
  const name = spec?.name ?? upstreamName
  if (name && name !== id) return name
  const match = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/.exec(id)
  if (!match) return id
  const [, family, major, minor] = match
  return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`
}

function modelEntry(spec, id) {
  const variants = {}
  for (const effort of spec.efforts) variants[effort] = {}
  return {
    id,
    name: spec.name,
    limit: { context: spec.context, output: spec.output },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"] },
    variants,
    ...(spec.serviceTiers ? { serviceTiers: spec.serviceTiers } : {}),
  }
}

function fallbackModels(models) {
  for (const [id, model] of Object.entries(models ?? {})) {
    const tiers = MODELS[id]?.serviceTiers
    if (tiers && model) model.serviceTiers ??= tiers
  }
  return models
}

function wireEntry(entry, { apiId, responsesBaseUrl, v1BaseUrl, name, rate, reasoning = true }) {
  const claude = isClaudeModel(entry.id)
  const out = {
    ...entry,
    id: apiId ?? entry.id,
    name: name ?? entry.name,
    api: {
      id: apiId ?? entry.id,
      url: claude ? v1BaseUrl : responsesBaseUrl,
      npm: claude ? "@ai-sdk/anthropic" : "@ai-sdk/openai",
    },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: false,
      toolcall: entry.tool_call !== false,
      input: { text: true },
      output: { text: true },
    },
    variants: entry.variants ?? {},
  }
  if (typeof rate === "number") out.rate = rate
  return out
}

async function browserAuthorize({ panelBase, userAgent, autoProvisionKeys }) {
  const session = await openBrowserSession(PANEL_LOGIN, {
    targetPrefix: `${PANEL_SITE}/`,
  })
  return {
    url: "",
    instructions: "在刚打开的浏览器窗口里登录星驰（xingchiapi.com），登录完插件会自动接手。",
    method: "auto",
    opened: true,
    callback: async () => {
      try {
        const found = await session.session(5 * 60 * 1000)
        if (!found?.accessToken) {
          return { type: "failed", error: "登录超时了，请重新发起登录" }
        }
        const ua = pickPanelUserAgent(userAgent)
        const key = await resolvePanelApiKey(panelBase, found.accessToken, ua, autoProvisionKeys)
        if (!key) {
          return {
            type: "failed",
            error: autoProvisionKeys
              ? "未能确认可用的 API key，请重试登录或使用面板中已绑定分组的 key"
              : "没有找到已绑定分组的 API key。请先在星驰面板创建并分配 API key，再重新登录；如需插件自动创建/分配 key，请显式启用 autoProvisionKeys。",
          }
        }
        const { groupKeys, keyGroups } = await ensureGroupKeys(
          panelBase,
          found.accessToken,
          ua,
          key,
          autoProvisionKeys,
        )
        return {
          type: "success",
          access: key,
          refresh: found.refreshToken,
          expires: found.expiresAt ?? 0,
          panelToken: found.accessToken,
          accountId: found.email,
          metadata: {
            email: found.email,
            panelToken: found.accessToken,
            refreshToken: found.refreshToken,
            groupKeys,
            primaryGroup: keyGroups[key] ?? 0,
          },
        }
      } catch (error) {
        return { type: "failed", error: String(error?.message ?? error).slice(0, 500) }
      } finally {
        await session.close()
      }
    },
  }
}

export const XingchiProPlugin = async (input, options) => {
  const magpieDir = String(input?.directory ?? input?.worktree ?? "").trim()
  const rawBase = String(options?.baseUrl ?? ROOT_BASE_URL).replace(/\/+$/, "")
  const rootBaseUrl = rawBase.endsWith("/v1") ? rawBase.slice(0, -3) : rawBase
  const v1BaseUrl = rawBase.endsWith("/v1") ? rawBase : `${rootBaseUrl}/v1`
  const responsesRootPath = options?.responsesRootPath !== false
  const responsesBaseUrl = responsesRootPath ? rootBaseUrl : v1BaseUrl
  const panelBase = options?.panelBaseUrl ?? panelBaseFrom(v1BaseUrl)
  const userAgentOverride = resolveUserAgent(options?.userAgent)
  const idleMs = toolIdleMs(options?.toolInputIdleSeconds)
  const preserveTurnState = options?.preserveTurnState !== false
  const transportRetry = options?.transportRetry !== false
  const historyPacking = options?.historyPacking !== false
  const presetModelTurns = options?.presetTurnLimits === false ? undefined : 100
  const repackQuantum =
    Number.isSafeInteger(options?.repackQuantum) && options.repackQuantum > 0
      ? Math.min(options.repackQuantum, 60)
      : undefined
  const autoProvisionKeys = options?.autoProvisionKeys === true

  const groupStore = groupCacheStore(magpieDir, rootBaseUrl, ROOT_BASE_URL)
  const groupRoutes = new Map()
  const turnStates = createTurnStateCache(500)
  const turnLimits = createTurnLimitCache(magpieDir)

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] = {
        ...(cfg.provider[PROVIDER] ?? {}),
        name: "星驰 Pro",
        npm: "@ai-sdk/openai",
        api: responsesBaseUrl,
        passthrough: true,
        models: Object.fromEntries(Object.entries(MODELS).map(([id, spec]) => [id, modelEntry(spec, id)])),
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "oauth",
          label: "Xingchi 浏览器登录（可自动签到）",
          authorize: () =>
            browserAuthorize({
              panelBase,
              userAgent: userAgentOverride,
              autoProvisionKeys,
            }),
        },
        {
          type: "api",
          label: "Xingchi API key",
          placeholder: "sk-…",
        },
        {
          type: "api",
          label: "Xingchi 网页令牌（服务器/Docker 可用，无需浏览器，可自动签到）",
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message: "网页 access_token",
              placeholder: "localStorage 的 auth_token",
            },
            {
              type: "password",
              key: "refreshToken",
              message: "refresh_token（可选，用于自动续期）",
              placeholder: "localStorage 的 refresh_token",
            },
            {
              type: "password",
              key: "apiKey",
              message: "API key（留空则自动选取）",
              placeholder: "sk-…",
            },
          ],
          async authorize(inputs) {
            const parsed = parseTokenInput(inputs?.accessToken)
            const accessToken = parsed.accessToken
            const refreshToken = parsed.refreshToken || String(inputs?.refreshToken ?? "").trim()
            const explicitKey = String(inputs?.apiKey ?? "").trim()
            const ua = pickPanelUserAgent(userAgentOverride)

            if (!accessToken) {
              return { type: "failed", error: "缺少 access_token" }
            }

            let email
            try {
              const me = await panelRequest(panelBase, "/auth/me", { token: accessToken, ua })
              if (!me.ok) {
                return {
                  type: "failed",
                  error: `网页令牌无效：${me.message ?? `HTTP ${me.status}`}`,
                }
              }
              email = me.data?.email ?? undefined
            } catch (err) {
              return { type: "failed", error: `无法访问面板：${String(err?.message ?? err)}` }
            }

            let key = explicitKey
            if (!key) {
              key = await resolvePanelApiKey(panelBase, accessToken, ua, autoProvisionKeys)
              if (!key) {
                return {
                  type: "failed",
                  error: autoProvisionKeys
                    ? "未能确认可用的 API key，请重试登录或使用面板中已绑定分组的 key"
                    : "没有找到已绑定分组的 API key。请先在星驰面板创建并分配 API key，再重试网页令牌登录；如需插件自动创建/分配 key，请显式启用 autoProvisionKeys。",
                }
              }
            }

            let groupKeys = {}
            let primaryGroup = 0
            try {
              const { groups, groupKeys: gk, keyGroups } = await ensureGroupKeys(
                panelBase,
                accessToken,
                ua,
                key,
                autoProvisionKeys,
              )
              groupKeys = gk
              primaryGroup = keyGroups[key] ?? 0
              await writeGroupCache(groupStore, {
                groups: Object.fromEntries(
                  groups.map((g) => [String(g.id), { name: g.name, rate: g.rate, source: g.source }]),
                ),
                models: {},
                primary: primaryGroup,
              })
            } catch {
              // 拿不到分组就不分组
            }

            return {
              type: "success",
              key,
              accountId: email,
              metadata: {
                email,
                accessToken,
                refreshToken,
                groupKeys,
                primaryGroup,
              },
            }
          },
        },
      ],

      async usage(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        if (!key) return { error: "没有登录", windows: [] }
        const ua = pickPanelUserAgent(userAgentOverride)
        try {
          const res = await fetch(`${v1BaseUrl}/usage`, {
            headers: { authorization: `Bearer ${key}`, "user-agent": ua },
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok) return { error: `星驰 answered ${res.status}`, windows: [] }
          const u = await res.json()

          const quota = u?.quota ?? {}
          const unit =
            typeof u?.unit === "string"
              ? u.unit
              : typeof quota.unit === "string"
                ? quota.unit
                : "USD"
          const balance = Number(u?.balance ?? quota.remaining)
          const remaining = Number(u?.remaining ?? quota.remaining)
          const limit = Number(quota.limit)
          const used = Number(quota.used)

          const today = u?.usage?.today ?? {}
          const requests = Number(today.requests)
          const tokens = Number(today.total_tokens)

          const days = Array.isArray(u?.daily_usage) ? u.daily_usage : []
          const sumDays = () => days.reduce((a, d) => a + (Number(d?.actual_cost ?? d?.cost ?? 0) || 0), 0)
          const totalUsage = u?.usage?.total ?? {}
          let spent = Number(totalUsage.actual_cost ?? totalUsage.cost)
          if (!Number.isFinite(spent)) spent = sumDays()
          let todayCost = Number(today.actual_cost ?? today.cost)
          if (!Number.isFinite(todayCost)) todayCost = sumDays()

          const windows = []
          if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used)) {
            const pct = (used / limit) * 100
            windows.push({
              name: "额度",
              used: pct,
              amount: used,
              limit,
              unit,
              display: `${used.toFixed(2)} / ${limit.toFixed(2)} ${unit} · 剩余 ${(100 - pct).toFixed(1)}%`,
            })
          } else if (Number.isFinite(spent) && Number.isFinite(balance) && spent + balance > 0) {
            const granted = balance + spent
            const pct = (spent / granted) * 100
            windows.push({
              name: "额度",
              used: pct,
              amount: spent,
              limit: granted,
              unit,
              display: `${spent.toFixed(2)} / ${granted.toFixed(2)} ${unit} · 剩余 ${(100 - pct).toFixed(1)}%`,
            })
          }

          if (Number.isFinite(todayCost) && todayCost > 0) {
            const bits = [`${todayCost.toFixed(2)} ${unit}`]
            if (Number.isFinite(requests) && requests > 0) bits.push(`${requests} 次请求`)
            if (Number.isFinite(tokens) && tokens > 0) bits.push(`${tokens} tokens`)
            windows.push({ name: "今日消费", display: bits.join(" · "), aside: true })
          }

          const panelSignal = AbortSignal.timeout(3000)
          const panel = await readPanelUsageWindows(input, PROVIDER, auth, panelBase, ua, panelSignal)
          windows.push(...panel.windows)

          try {
            const lotWin = await tickLottery(input, PROVIDER, panel.auth, panelBase, ua, spent, panelSignal)
            if (lotWin) windows.push(lotWin)
          } catch {}

          const out = { plan: u?.planName ?? u?.mode ?? null, windows }
          const shown = Number.isFinite(balance) ? balance : remaining
          if (Number.isFinite(shown)) out.balance = `${shown.toFixed(2)} ${unit}`
          return out
        } catch (err) {
          return { error: String(err?.message ?? err), windows: [] }
        }
      },

      async checkin(getAuth) {
        const auth = await getAuth()
        if (!apiKeyOf(auth)) return { outcome: "failed", message: "账号未登录" }

        const ua = pickPanelUserAgent(userAgentOverride)
        let token = String(panelTokenOf(auth) ?? "").trim()
        if (!token) {
          return {
            outcome: "ineligible",
            message: "该账号没有网页会话令牌，无法自动签到。请用「Xingchi 浏览器登录」或「网页令牌」方式登录。",
          }
        }

        let state
        try {
          state = await panelRequest(panelBase, "/user/checkin", { token, ua })
        } catch (err) {
          return { outcome: "failed", message: `无法访问面板：${String(err?.message ?? err)}` }
        }

        if (state.status === 401) {
          const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), ua)
          if (!renewed) {
            return {
              outcome: "failed",
              message: `网页会话已过期，请重新登录（magpie plugin login ${PROVIDER}）`,
            }
          }
          token = renewed.accessToken
          await persistPanelSession(input, PROVIDER, auth, renewed)
          try {
            state = await panelRequest(panelBase, "/user/checkin", { token, ua })
          } catch (err) {
            return { outcome: "failed", message: `无法访问面板：${String(err?.message ?? err)}` }
          }
        }

        if (!state.ok) {
          return { outcome: "failed", message: `读取签到状态失败：${state.message ?? `HTTP ${state.status}`}` }
        }

        const status = state.data ?? {}
        const next = typeof status.next_claim_at === "string" ? status.next_claim_at : ""
        if (status.enabled === false) {
          return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
        }

        const finish = async (result) => {
          const lottery = await drainLottery(panelBase, token, ua).catch(() => null)
          if (lottery?.message) result.message = `${result.message} · ${lottery.message}`
          return result
        }

        if (status.claimed_today === true) {
          const total = typeof status.total_count === "number" ? status.total_count : undefined
          return await finish({
            outcome: "done",
            streak: total,
            ...(next ? { until: next } : {}),
            message: `今天已签到${total ? `，累计 ${total} 次` : ""}`,
          })
        }

        let claim
        try {
          claim = await panelRequest(panelBase, "/user/checkin", { method: "POST", token, ua })
        } catch (err) {
          return { outcome: "failed", message: `签到失败：${String(err?.message ?? err)}` }
        }

        if (panelSucceeded(claim)) {
          const amount = claim.data?.amount ?? status.amount
          const total = claim.data?.status?.total_count ?? status.total_count
          return await finish({
            outcome: "claimed",
            credit: typeof amount === "number" ? amount : undefined,
            streak: typeof total === "number" ? total : undefined,
            ...(next ? { until: next } : {}),
            message: `签到成功，获得 ${typeof amount === "number" ? amount : 0} 额度`,
          })
        }
        if (claim.reason === "CHECKIN_ALREADY_CLAIMED") {
          return await finish({
            outcome: "done",
            ...(next ? { until: next } : {}),
            message: "今天已经签过到了",
          })
        }
        return { outcome: "failed", message: `签到失败：${claim.message ?? `HTTP ${claim.status}`}` }
      },

      refreshLead: 5 * 60 * 1000,
      async refresh(auth) {
        const refreshToken = refreshTokenOf(auth)
        if (!refreshToken) return {}
        const renewed = await refreshPanelSession(panelBase, refreshToken, pickPanelUserAgent(userAgentOverride))
        if (!renewed) return {}
        return {
          access: apiKeyOf(auth),
          refresh: renewed.refreshToken,
          expires: renewed.expiresAt,
          panelToken: renewed.accessToken,
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        const defaultKey = apiKeyOf(auth)
        if (!defaultKey) return {}

        return {
          baseURL: responsesBaseUrl,
          apiKey: defaultKey,
          async fetch(reqInput, init) {
            const incomingHeaders = new Headers(init?.headers ?? reqInput?.headers)
            const targetUrl = rewriteUpstreamUrl(reqInput, { rootBaseUrl, responsesRootPath })
            const credentialAllowed = sameOriginAsBase(targetUrl, rootBaseUrl)
            const multipart = incomingHeaders.get("content-type")?.includes("multipart")

            let sourceBody = init?.body
            if (sourceBody == null && !multipart && reqInput instanceof Request && reqInput.body) {
              sourceBody = await reqInput.clone().arrayBuffer()
            }

            let parsedBody = null
            let bodyText = null
            if (sourceBody != null && !multipart) {
              bodyText =
                typeof sourceBody === "string" ? sourceBody : new TextDecoder().decode(sourceBody)
              try {
                const candidate = JSON.parse(bodyText)
                if (candidate && typeof candidate === "object") parsedBody = candidate
              } catch {}
            }

            const rawModel = typeof parsedBody?.model === "string" ? parsedBody.model : undefined
            const groupMark = extractGroupMark(rawModel)
            const upstreamModel = groupMark ? groupMark.clean : rawModel
            const claudeRequest = isClaudeModel(upstreamModel)
            const nativeCodex = !claudeRequest && isNativeCodexRequest(incomingHeaders, parsedBody)
            const nativeClaude = claudeRequest && isNativeClaudeRequest(incomingHeaders)
            // 非原生 Codex 客户端（Claude Code / OpenCode 等）调用 GPT/Codex 模型时，
            // 在网关侧模拟 Codex CLI 身份，避免上游按客户端类型拒绝。
            const simulateCodex =
              !nativeCodex && !nativeClaude && requiresCodexClient(upstreamModel)
            let sessionId = sessionIdFromHeaders(incomingHeaders, parsedBody)
            if (!sessionId && simulateCodex) sessionId = deriveCodexSessionId(parsedBody)

            // 按多分组路由挑选对应 API key（不改写请求体）
            let activeKey = defaultKey
            if (credentialAllowed && upstreamModel) {
              const currentAuth = await getAuth()
              const routing = groupRoutes.get(apiKeyOf(currentAuth)) ?? currentAuth?.metadata ?? {}
              const group = groupMark?.group ?? routing.modelGroups?.[upstreamModel]
              if (group) {
                const groupKey = routing.groupKeys?.[group]
                if (!groupKey) {
                  return Response.json(
                    {
                      error: {
                        code: "group_key_unavailable",
                        message:
                          "The API key for this Xingchi model group is unavailable. Refresh the model list or sign in again.",
                      },
                    },
                    { status: 503 },
                  )
                }
                activeKey = groupKey
              }
            }

            const rawReasoningEffort =
              typeof parsedBody?.reasoning?.effort === "string" ? parsedBody.reasoning.effort : undefined
            const codexMeta =
              simulateCodex && sessionId
                ? codexTurnMetadataText({
                    sessionId,
                    model: upstreamModel,
                    reasoningEffort:
                      rawReasoningEffort?.toLowerCase() === "ultra" ? "max" : rawReasoningEffort,
                    installationId: codexInstallationId(activeKey || defaultKey),
                  })
                : ""

            // 准备最终请求体：原生 Codex / 原生 Claude 未超限时原字节透传，绝不重排或增删字段；
            // Responses 请求若接近或触及 100 轮上限，则在保留开头 developer/additional_tools 的前提下无损归档旧历史。
            const isResponsesBody = Boolean(
              parsedBody && typeof parsedBody === "object" && Array.isArray(parsedBody.input) && !claudeRequest,
            )
            const scope =
              isResponsesBody && credentialAllowed && upstreamModel
                ? turnLimitScope(targetUrl, activeKey, upstreamModel)
                : undefined
            const modelScope =
              isResponsesBody && credentialAllowed && upstreamModel
                ? turnLimitScope(targetUrl, activeKey, upstreamModel, "model")
                : undefined
            const canPack =
              historyPacking &&
              isResponsesBody &&
              (parsedBody.input.filter((item) => item?.role === "user").length > 1 ||
                countResponsesModelTurns(parsedBody.input) > 0)

            let baseBodyText = bodyText
            let baseBodyChanged = false
            const encode =
              bodyText == null
                ? null
                : typeof sourceBody === "string"
                  ? (value) => value
                  : (value) => (value === bodyText ? sourceBody : new TextEncoder().encode(value))

            if (bodyText != null) {
              if (nativeCodex || nativeClaude) {
                const cleaned = cleanPassthroughBodyText(bodyText, {
                  parsed: parsedBody,
                  upstreamModel,
                  groupMarkRaw: groupMark?.raw,
                  providerId: PROVIDER,
                })
                baseBodyText = cleaned.text
                baseBodyChanged = cleaned.changed
              } else if (claudeRequest && parsedBody) {
                let nextObj = parsedBody
                if (groupMark) nextObj = { ...nextObj, model: upstreamModel }
                nextObj = withClaudeCodeIdentity(nextObj)
                if (nextObj !== parsedBody) {
                  baseBodyText = JSON.stringify(nextObj)
                  baseBodyChanged = true
                }
              } else {
                let nextText = bodyText
                if (groupMark) {
                  nextText = cleanPassthroughBodyText(nextText, {
                    parsed: parsedBody,
                    upstreamModel,
                    groupMarkRaw: groupMark.raw,
                    providerId: PROVIDER,
                  }).text
                }
                let normalized = normalizeFallbackResponsesBody(nextText)
                if (simulateCodex && sessionId) {
                  try {
                    const parsed = JSON.parse(normalized)
                    let identified = retainOnlyCodexNativeBody(parsed)
                    identified = applyCodexClientMetadata(identified, { sessionId, codexMeta })
                    if (identified !== parsed) normalized = JSON.stringify(identified)
                  } catch {}
                }
                if (normalized !== bodyText) {
                  baseBodyText = normalized
                  baseBodyChanged = true
                }
              }
            }

            const buildSerializedBody = async () => {
              if (baseBodyText == null) return { body: sourceBody, serializedText: null, sentModels: 0 }
              if (!canPack || !scope) {
                return {
                  body: baseBodyChanged ? encode(baseBodyText) : sourceBody,
                  serializedText: baseBodyText,
                  sentModels: isResponsesBody ? countResponsesModelTurns(parsedBody.input) : 0,
                }
              }
              const [maxTurns, learnedModelTurns] = await Promise.all([
                turnLimits.get(scope),
                turnLimits.get(modelScope),
              ])
              const maxModelTurns = learnedModelTurns ?? presetModelTurns
              const baseObj = baseBodyChanged ? JSON.parse(baseBodyText) : parsedBody
              const packedInput = packResponsesHistory(baseObj.input, maxTurns, maxModelTurns, repackQuantum)
              if (packedInput === baseObj.input) {
                // 未超限：零改写，保持原始透传字节
                return {
                  body: baseBodyChanged ? encode(baseBodyText) : sourceBody,
                  serializedText: baseBodyText,
                  sentModels: countResponsesModelTurns(baseObj.input),
                }
              }
              const nextText = JSON.stringify({ ...baseObj, input: packedInput })
              return {
                body: encode(nextText),
                serializedText: nextText,
                sentModels: countResponsesModelTurns(packedInput),
              }
            }

            let targetOrigin = ""
            try {
              targetOrigin = new URL(targetUrl).origin
            } catch {}
            const cachedTurnState =
              preserveTurnState && credentialAllowed && (nativeCodex || simulateCodex)
                ? turnStates.get(targetOrigin, activeKey, sessionId)
                : ""

            const headers = prepareDirectHeaders(incomingHeaders, {
              credentialAllowed,
              key: activeKey,
              claudeRequest,
              nativeCodex,
              nativeClaude,
              upstreamModel,
              providerId: PROVIDER,
              userAgentOverride,
              cachedTurnState,
              simulateCodex,
              sessionId,
              codexMeta,
            })

            // fetch 不会像 Authorization 一样在跨域重定向时自动剥离 x-api-key
            const redirect = headers.has("x-api-key") ? "manual" : init?.redirect
            const signal = init?.signal ?? reqInput?.signal

            let turnRetried = false
            let transportRetried = false
            let built = await buildSerializedBody()

            for (;;) {
              const rememberFeedback = async (feedback, sentModels) => {
                if (!feedback || !scope) return
                if (feedback.metric === "user") {
                  await turnLimits.remember(scope, feedback.limit)
                  return
                }
                if (feedback.limit === undefined && sentModels === 0) return
                const proposed =
                  feedback.limit === undefined
                    ? Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2)
                    : Math.max(0, feedback.limit - 5)
                await turnLimits.remember(modelScope, proposed, "model")
              }

              const send = () =>
                fetch(targetUrl, {
                  ...init,
                  method: init?.method ?? (reqInput instanceof Request ? reqInput.method : undefined),
                  headers,
                  body: built.body,
                  redirect,
                  signal,
                })

              signal?.throwIfAborted()
              const affinity = preserveTurnState && credentialAllowed && (nativeCodex || simulateCodex) && sessionId
                ? turnStates.begin(targetOrigin, activeKey, sessionId)
                : undefined
              const finish = (success, nextState) => {
                affinity?.(success, nextState)
                if (!success && cachedTurnState && !incomingHeaders.has("x-codex-turn-state")) {
                  headers.delete("x-codex-turn-state")
                }
              }
              if (built.serializedText !== bodyText) headers.delete("content-length")
              let response
              try {
                response = await send()
              } catch (error) {
                finish(false)
                if (transportRetry && !transportRetried && isRetryableTransportError(error) && !signal?.aborted) {
                  transportRetried = true
                  await delay(800, undefined, { signal }).catch(() => {})
                  if (signal?.aborted) throw error
                  continue
                }
                throw error
              }

              // 检测上游返回的 100 轮/单会话轮次上限报错（覆盖 SSE 流开头与非流式 JSON 错误）
              const nextState = response.headers.get("x-codex-turn-state")
              let successful = response.ok
              if (scope && response) {
                const contentType = response.headers?.get("content-type") ?? ""
                if (response.body && isEventStream(contentType)) {
                  const inspected = await inspectStreamTurnLimit(
                    response,
                    (fb) => rememberFeedback(fb, built.sentModels),
                    {
                      peek: canPack && !turnRetried,
                      idleMs: successful ? idleMs : 0,
                      onResult: ok => finish(successful && ok, nextState),
                      signal,
                    },
                  )
                  response = inspected.response
                  if (inspected.feedback !== undefined) {
                    await rememberFeedback(inspected.feedback, built.sentModels)
                    if (canPack && !turnRetried) {
                      const nextBuilt = await buildSerializedBody()
                      if (nextBuilt.serializedText !== built.serializedText) {
                        turnRetried = true
                        await response.body?.cancel?.().catch(() => {})
                        built = nextBuilt
                        continue
                      }
                    }
                  }
                  return response
                } else if (!response.ok || contentType.toLowerCase().includes("application/json")) {
                  const cloneText = await response.clone().text().catch(() => "")
                  let payload
                  try {
                    payload = JSON.parse(cloneText)
                  } catch {}
                  successful = successful && !!payload && !payload.error && !payload.response?.error &&
                    !["failed", "incomplete", "cancelled", "canceled"].includes(payload.status ?? payload.response?.status)
                  const feedback = parseTurnFeedback(payload)
                  if (!successful || feedback !== undefined) finish(false)
                  if (feedback !== undefined) {
                    await rememberFeedback(feedback, built.sentModels)
                    if (canPack && !turnRetried) {
                      const nextBuilt = await buildSerializedBody()
                      if (nextBuilt.serializedText !== built.serializedText) {
                        turnRetried = true
                        await response.body?.cancel?.().catch(() => {})
                        built = nextBuilt
                        continue
                      }
                    }
                  }
                }
              }

              finish(successful, nextState)
              return response
            }
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const key = apiKeyOf(auth)
        if (!key) return fallbackModels(provider.models)
        const ua = pickPanelUserAgent(userAgentOverride)
        const token = String(panelTokenOf(auth) ?? "").trim()

        if (token) {
          try {
            const { groups, groupKeys, keyGroups } = await collectGroupKeys(panelBase, token, ua, key)
            if (Object.keys(groupKeys).length) {
              const savedPrimary = Number(auth?.metadata?.primaryGroup ?? 0)
              const primary =
                savedPrimary && (!groupKeys[savedPrimary] || groupKeys[savedPrimary] === key)
                  ? savedPrimary
                  : keyGroups[key] ?? 0
              const groupCache = {
                groups: Object.fromEntries(
                  groups.map((g) => [String(g.id), { name: g.name, rate: g.rate, source: g.source }]),
                ),
                models: {},
                primary,
              }
              await writeGroupCache(groupStore, groupCache)
              const out = {}
              const modelGroup = new Map()
              const balances = await readPanelBalances(panelBase, token, ua)

              const rateSeen = new Map()
              for (const g of groups) {
                const label = rateLabel(g.rate)
                rateSeen.set(label, (rateSeen.get(label) ?? 0) + 1)
              }

              const orderedGroups = [...groups].sort(
                (a, b) =>
                  Number(groupUsable(b, balances)) - Number(groupUsable(a, balances)) ||
                  Number(b.id === primary) - Number(a.id === primary),
              )
              for (const g of orderedGroups) {
                const gkey = groupKeys[g.id]
                if (!gkey) continue
                const rows = await listModelsForKey(v1BaseUrl, gkey, ua)
                for (const row of rows) {
                  const id = row?.id
                  if (!id || id.startsWith("gpt-image") || Object.hasOwn(out, id)) continue
                  const spec = MODELS[id] ?? CLAUDE_MODELS[id]
                  const label = rateLabel(g.rate)
                  const name =
                    `${modelDisplayName(id, row.display_name)} · ${label}` +
                    (rateSeen.get(label) > 1 && g.name ? `（${g.name}）` : "") +
                    (groupUsable(g, balances) ? "" : "（余额不足）")
                  out[id] = wireEntry(
                    spec
                      ? modelEntry(spec, id)
                      : {
                          id,
                          name: row.display_name ?? id,
                          limit: liveModelLimit(id),
                          reasoning: false,
                          tool_call: true,
                          modalities: { input: ["text"] },
                        },
                    {
                      apiId: id,
                      responsesBaseUrl,
                      v1BaseUrl,
                      name,
                      rate: g.rate,
                      reasoning: spec !== undefined,
                    },
                  )
                  if (!modelGroup.has(id)) modelGroup.set(id, g.id)
                }
              }

              await writeGroupCache(groupStore, {
                ...groupCache,
                models: Object.fromEntries(modelGroup),
              })
              const modelGroups = Object.fromEntries(modelGroup)
              groupRoutes.set(key, { groupKeys, modelGroups })
              await saveGroupKeys(input, PROVIDER, auth, groupKeys, primary, modelGroups)
              return out
            }
          } catch {
            // 面板不可用时退回单 key 列模型
          }
        }

        const cache = await readGroupCache(groupStore)
        const rows = await listModelsForKey(v1BaseUrl, key, ua)
        if (!rows.length) return fallbackModels(provider.models)

        const out = {}
        for (const row of rows) {
          const id = row?.id
          if (!id || id.startsWith("gpt-image")) continue
          const spec = MODELS[id] ?? CLAUDE_MODELS[id]
          const groupId = cache?.models?.[id] ?? cache?.primary
          const group = groupId ? cache?.groups?.[String(groupId)] : null
          const label = group ? rateLabel(group.rate) : ""
          const name = group
            ? `${modelDisplayName(id, row.display_name)} · ${label}`
            : modelDisplayName(id, row.display_name)
          out[id] = wireEntry(
            spec
              ? modelEntry(spec, id)
              : {
                  id,
                  name: row.display_name ?? id,
                  limit: liveModelLimit(id),
                  reasoning: false,
                  tool_call: true,
                  modalities: { input: ["text"] },
                },
            {
              apiId: id,
              responsesBaseUrl,
              v1BaseUrl,
              name,
              rate: group?.rate,
              reasoning: spec !== undefined,
            },
          )
        }
        return out
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  ROOT_BASE_URL,
  V1_BASE_URL,
  MODELS,
  CLAUDE_MODELS,
  wireEntry,
  modelDisplayName,
  stripGroupMark,
}

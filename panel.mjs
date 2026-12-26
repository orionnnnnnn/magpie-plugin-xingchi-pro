// 星驰面板 API（JWT 续期、多分组 Key 路由、余额、每日签到、周转盘抽奖与盲盒）
// 独立缓存文件（xingchi-pro-*.json），与旧版 magpie-plugin-xingchi 互不干扰。

import { readFile, writeFile, rename, rm } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { join as joinPath } from "node:path"

export const PANEL_SITE = "https://xingchiapi.com"
export const PANEL_LOGIN = `${PANEL_SITE}/login`
const PANEL_PREFIX = "/api/v1"
const GROUPS_FILE = "xingchi-pro-groups.json"
const LOTTERY_GATE_FILE = "xingchi-pro-lottery-gate.json"
const LOTTERY_MIN_GAP_MS = 2 * 60 * 60 * 1000
const PENDING_MIN_GAP_MS = 3 * 60 * 1000

const panelKeyWrites = new Map()
const lotteryStores = new Map()

export function panelBaseFrom(baseUrl) {
  const trimmed = String(baseUrl ?? "").replace(/\/+$/, "")
  if (!trimmed) return ""
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed
}

export function panelUrl(panelBase, path) {
  return `${String(panelBase).replace(/\/+$/, "")}${PANEL_PREFIX}${path}`
}

export function rateLabel(rate) {
  const n = Number(rate)
  if (!Number.isFinite(n)) return "1x"
  return `${n}x`
}

export function isActiveKey(key) {
  const status = String(key?.status ?? "").toLowerCase()
  return status === "" || status === "active" || status === "enabled"
}

export function apiKeyOf(auth) {
  return auth?.key ?? auth?.access ?? auth?.metadata?.apiKey ?? ""
}

export function panelTokenOf(auth) {
  return auth?.panelToken ?? auth?.metadata?.panelToken ?? auth?.metadata?.accessToken ?? ""
}

export function refreshTokenOf(auth) {
  return auth?.refresh ?? auth?.metadata?.refreshToken ?? ""
}

export function emailOf(auth) {
  return auth?.accountId ?? auth?.metadata?.email ?? undefined
}

export function parseTokenInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return { accessToken: "", refreshToken: "" }
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text)
      return {
        accessToken: String(obj.access_token ?? obj.accessToken ?? obj.token ?? "").trim(),
        refreshToken: String(obj.refresh_token ?? obj.refreshToken ?? "").trim(),
      }
    } catch {
      // 按裸 token 处理
    }
  }
  return { accessToken: text, refreshToken: "" }
}

export async function panelRequest(panelBase, path, options = {}) {
  const { token, method = "GET", body, ua, signal } = options
  const headers = { accept: "application/json" }
  if (token) headers.authorization = `Bearer ${token}`
  if (ua) headers["user-agent"] = ua
  if (body !== undefined) headers["content-type"] = "application/json"

  const res = await fetch(panelUrl(panelBase, path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(10000),
  })

  const text = await res.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const payload =
    parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed

  return {
    status: res.status,
    ok: res.ok,
    code: parsed?.code,
    data: payload,
    reason: parsed && typeof parsed === "object" ? parsed.reason : undefined,
    message: parsed && typeof parsed === "object" ? parsed.message : undefined,
  }
}

export function panelSucceeded({ ok, code }) {
  return ok && (code === undefined || code === 0)
}

export function extractList(data, missing = []) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== "object") return missing
  for (const field of ["items", "list", "records", "rows", "data"]) {
    const value = data[field]
    if (Array.isArray(value)) return value
  }
  return missing
}

export async function refreshPanelSession(panelBase, refreshToken, ua, signal) {
  if (!refreshToken) return null
  try {
    const res = await panelRequest(panelBase, "/auth/refresh", {
      method: "POST",
      body: { refresh_token: refreshToken },
      ua,
      signal,
    })
    if (!res.ok) return null
    const data = res.data ?? {}
    if (!data.access_token) return null
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : 0,
    }
  } catch {
    return null
  }
}

export async function persistPanelSession(input, providerId, auth, renewed) {
  try {
    const body =
      auth?.type === "oauth"
        ? {
            type: "oauth",
            access: apiKeyOf(auth),
            refresh: renewed.refreshToken,
            expires: renewed.expiresAt,
            panelToken: renewed.accessToken,
            accountId: emailOf(auth),
            metadata: {
              ...(auth?.metadata ?? {}),
              panelToken: renewed.accessToken,
              refreshToken: renewed.refreshToken,
            },
          }
        : {
            type: "api",
            key: apiKeyOf(auth),
            metadata: {
              ...(auth?.metadata ?? {}),
              accessToken: renewed.accessToken,
              refreshToken: renewed.refreshToken,
            },
          }
    await input?.client?.auth?.set?.({ path: { id: providerId }, body })
  } catch {
    // 忽略落盘失败
  }
}

export function renewedPanelAuth(auth, renewed) {
  return {
    ...auth,
    panelToken: renewed.accessToken,
    refresh: renewed.refreshToken,
    metadata: { ...auth?.metadata, panelToken: renewed.accessToken, refreshToken: renewed.refreshToken },
  }
}

export function groupCacheStore(directory, rootBaseUrl, defaultRootBaseUrl) {
  const file =
    rootBaseUrl === defaultRootBaseUrl
      ? GROUPS_FILE
      : `xingchi-pro-groups-${createHash("sha256").update(rootBaseUrl).digest("hex").slice(0, 16)}.json`
  return {
    path: directory ? joinPath(directory, file) : null,
    current: null,
    lastText: "",
  }
}

export async function readGroupCache(store) {
  if (store.current) return store.current
  if (!store.path) return null
  try {
    const data = JSON.parse(await readFile(store.path, "utf8"))
    if (data && typeof data === "object") {
      store.current = data
      return data
    }
  } catch {
    // 不存在或不可读
  }
  return null
}

export async function writeGroupCache(store, data) {
  store.current = data
  if (!store.path) return
  let text
  try {
    text = JSON.stringify(data)
  } catch {
    return
  }
  if (text === store.lastText) return
  try {
    const tmp = `${store.path}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(tmp, text, { mode: 0o600 })
    await rename(tmp, store.path)
    store.lastText = text
  } catch {
    // 写盘失败不影响列模型
  }
}

export async function listGroups(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/groups/available", { token, ua })
    if (!panelSucceeded(res)) return []
    return extractList(res.data)
      .map((g) => ({
        id: Number(g?.id),
        name: typeof g?.name === "string" ? g.name : "",
        rate: Number(g?.rate_multiplier ?? 1) || 1,
        source: typeof g?.balance_source === "string" ? g.balance_source : "normal",
        maxEffort: typeof g?.max_reasoning_effort === "string" ? g.max_reasoning_effort : "",
      }))
      .filter((g) => Number.isSafeInteger(g.id) && g.id > 0)
  } catch {
    return []
  }
}

export async function listPanelKeys(panelBase, token, ua) {
  const keys = []
  const ids = new Set()
  const signal = AbortSignal.timeout(15000)
  let size = 100
  let total
  let pages
  try {
    for (let page = 1; ; page++) {
      const res = await panelRequest(panelBase, `/keys?page=${page}&page_size=${size}`, { token, ua, signal })
      if (!panelSucceeded(res)) return null
      const data = res.data
      const items = extractList(data, null)
      if (
        !items ||
        items.some((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return true
          const group = item.group_id
          if (group === null) return false
          if (typeof group !== "number" && typeof group !== "string") return true
          const groupId = Number(group)
          return !Number.isSafeInteger(groupId) || groupId < 1
        })
      ) {
        return null
      }
      if (page === 1) {
        if (
          data.page === undefined &&
          data.page_size === undefined &&
          data.total === undefined &&
          data.pages === undefined
        ) {
          return items.length < size ? items : null
        }
        total = data.total
        size = data.page_size
        pages = data.pages
        if (
          !Number.isSafeInteger(total) ||
          total < 0 ||
          !Number.isSafeInteger(size) ||
          size < 1 ||
          (pages !== Math.ceil(total / size) && !(total === 0 && pages === 1))
        ) {
          return null
        }
      }
      if (
        data.page !== page ||
        data.page_size !== size ||
        data.total !== total ||
        data.pages !== pages ||
        items.length !== Math.min(size, total - keys.length)
      ) {
        return null
      }
      for (const item of items) {
        if (item.id != null) {
          if (ids.has(item.id)) return null
          ids.add(item.id)
        }
        keys.push(item)
      }
      if (page >= pages) return keys
    }
  } catch {
    return null
  }
}

async function withPanelKeyWrite(panelBase, run) {
  const scope = panelUrl(panelBase, "/keys")
  const previous = panelKeyWrites.get(scope) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(run)
  panelKeyWrites.set(scope, current)
  try {
    return await current
  } finally {
    if (panelKeyWrites.get(scope) === current) panelKeyWrites.delete(scope)
  }
}

async function createPanelKey(panelBase, token, ua, name, groupId) {
  try {
    const res = await panelRequest(panelBase, "/keys", {
      method: "POST",
      token,
      ua,
      body: { name, group_id: groupId },
    })
    if (panelSucceeded(res) && typeof res.data?.key === "string") return res.data.key
  } catch {
    // 结果不确定，不重试创建
  }
  return ""
}

async function resolveGroupId(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/groups/available", { token, ua })
    if (!panelSucceeded(res)) return 0
    const active = extractList(res.data).find((group) => {
      const status = String(group?.status ?? "").toLowerCase()
      return status === "" || status === "active"
    })
    const id = Number(active?.id)
    return Number.isSafeInteger(id) && id > 0 ? id : 0
  } catch {
    return 0
  }
}

export function resolvePanelApiKey(panelBase, token, ua, provision = false) {
  return withPanelKeyWrite(panelBase, async () => {
    const list = await listPanelKeys(panelBase, token, ua)
    if (!list) return ""
    const active = list.filter(isActiveKey)
    const usable = active.find((item) => Number(item.group_id) > 0 && typeof item.key === "string" && item.key)
    if (usable) return usable.key
    if (!provision) return ""

    const groupId = await resolveGroupId(panelBase, token, ua)
    if (!groupId || active.some((item) => Number(item.group_id) === groupId)) return ""

    const orphan = active.find((item) => item.group_id == null && item.key && item.name === "magpie")
    if (orphan) {
      const id = Number(orphan.id)
      if (!Number.isSafeInteger(id) || id < 1) return ""
      try {
        const updated = await panelRequest(panelBase, `/keys/${id}`, {
          method: "PUT",
          token,
          ua,
          body: { group_id: groupId },
        })
        if (panelSucceeded(updated) && updated.data) return updated.data?.key ?? orphan.key
      } catch {
        // 不再补建
      }
      return ""
    }
    return createPanelKey(panelBase, token, ua, "magpie", groupId)
  })
}

export async function collectGroupKeys(panelBase, token, ua, primaryKey, provision = false) {
  const groups = await listGroups(panelBase, token, ua)
  const groupKeys = {}
  const keyGroups = Object.create(null)
  const keys = groups.length ? await listPanelKeys(panelBase, token, ua) : null
  for (const g of keys ? groups : []) {
    if (groupKeys[g.id]) continue
    const active = keys.filter((item) => Number(item.group_id) === g.id && isActiveKey(item))
    const existing =
      active.find((item) => item.key && item.key === primaryKey) ??
      active.find((item) => typeof item.key === "string" && item.key)
    let key = existing?.key
    if (!key && provision && !active.length) {
      key = await createPanelKey(panelBase, token, ua, `magpie-g${g.id}`, g.id)
      if (!key) provision = false
    }
    if (key) {
      groupKeys[g.id] = key
      keyGroups[key] = g.id
    }
  }
  return { groups, groupKeys, keyGroups }
}

export function ensureGroupKeys(panelBase, token, ua, primaryKey, provision = false) {
  return withPanelKeyWrite(panelBase, () => collectGroupKeys(panelBase, token, ua, primaryKey, provision))
}

export async function saveGroupKeys(input, providerId, auth, groupKeys, primary, modelGroups) {
  try {
    const metadata = { ...(auth?.metadata ?? {}), groupKeys, primaryGroup: primary, modelGroups }
    await input?.client?.auth?.set?.({
      path: { id: providerId },
      body: { ...auth, metadata },
    })
  } catch {
    // 忽略
  }
}

export async function listModelsForKey(v1BaseUrl, key, ua) {
  try {
    const res = await fetch(`${v1BaseUrl}/models`, {
      headers: { authorization: `Bearer ${key}`, "user-agent": ua },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return []
    const body = await res.json()
    return Array.isArray(body?.data) ? body.data : []
  } catch {
    return []
  }
}

export async function readPanelBalances(panelBase, token, ua) {
  try {
    const res = await panelRequest(panelBase, "/user/profile", { token, ua })
    if (!res.ok) return null
    return {
      balance: Number(res.data?.balance),
      dedicated: Number(res.data?.dedicated_balance),
    }
  } catch {
    return null
  }
}

export function groupUsable(group, balances) {
  if (!balances) return true
  const pool = group.source === "dedicated" ? balances.dedicated : balances.balance
  return Number.isFinite(pool) ? pool > 0 : true
}

export async function readPanelUsageWindows(input, providerId, auth, panelBase, ua, signal = AbortSignal.timeout(3000)) {
  const token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) return { windows: [], auth }

  const read = (path, tk) => panelRequest(panelBase, path, { token: tk, ua, signal }).catch(() => null)
  let [checkin, profile] = await Promise.all([read("/user/checkin", token), read("/user/profile", token)])
  if (profile?.status === 401 && !signal.aborted) {
    const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), ua, signal)
    if (renewed) {
      await persistPanelSession(input, providerId, auth, renewed)
      auth = renewedPanelAuth(auth, renewed)
      const [nextCheckin, nextProfile] = await Promise.all([
        checkin?.ok ? checkin : read("/user/checkin", renewed.accessToken),
        read("/user/profile", renewed.accessToken),
      ])
      checkin = nextCheckin
      profile = nextProfile
    }
  }

  const windows = []
  if (checkin?.ok) {
    const status = checkin.data ?? {}
    if (status.enabled !== false) {
      const total = typeof status.total_count === "number" ? status.total_count : 0
      const amount = typeof status.amount === "number" ? status.amount : 0
      const next = typeof status.next_claim_at === "string" ? status.next_claim_at : ""
      windows.push({
        name: "每日签到",
        display:
          status.claimed_today === true
            ? `今日已签到 · 累计 ${total} 次`
            : `今日可签到 · 奖励 ${amount} 额度`,
        ...(next ? { resetsAt: next } : {}),
        aside: true,
      })
    }
  }
  const dedicated = profile?.ok ? Number(profile.data?.dedicated_balance) : NaN
  if (Number.isFinite(dedicated)) {
    windows.push({ name: "专属额度", display: `${dedicated.toFixed(2)} 额度`, aside: true })
  }
  return { windows, auth }
}

// ---- 转盘抽奖 + 开盲盒 ---------------------------------------------------

export async function stepLottery(panelBase, token, ua, signal = AbortSignal.timeout(3000)) {
  const out = {
    enabled: true,
    statusKnown: false,
    status: 0,
    action: "",
    balance: 0,
    blindTicket: 0,
    boxBalance: 0,
    boxDedicated: 0,
    ticketsLeft: 0,
    boxesLeft: 0,
    errors: [],
  }
  if (!token) return { ...out, enabled: false }

  const call = async (path, method = "GET") => {
    try {
      signal.throwIfAborted()
      return await panelRequest(panelBase, path, { token, method, ua, signal })
    } catch (err) {
      return { ok: false, status: 0, reason: "NETWORK", message: String(err?.message ?? err) }
    }
  }
  const busyRetry = async (fn, tries = 3) => {
    let last
    for (let i = 0; i < tries; i++) {
      last = await fn()
      if (panelSucceeded(last) || last.reason !== "LOTTERY_BUSY" || i === tries - 1) return last
      try {
        await delay(400 * (i + 1), undefined, { signal })
      } catch {
        return last
      }
    }
    return last
  }

  const status = await call("/lottery")
  out.status = status.status
  if (!panelSucceeded(status)) {
    out.errors.push(status.message ?? `HTTP ${status.status}`)
    return { ...out, enabled: false }
  }
  out.statusKnown = true
  if (status.data?.enabled === false) return { ...out, enabled: false }

  let tickets = Number(status.data?.available_tickets) || 0
  let boxes = Number(status.data?.available_blind_boxes) || 0
  const dailyLimit = Number(status.data?.daily_limit) || 0
  const drawsToday = Number(status.data?.draws_today) || 0
  out.ticketsLeft = tickets
  out.boxesLeft = boxes

  if (boxes > 0) {
    const info = await call("/lottery/blind-box")
    if (!panelSucceeded(info)) {
      out.status = info.status
      out.errors.push(info.message ?? `HTTP ${info.status}`)
      return out
    }
    if (info.data?.enabled === false) return out
    if (typeof info.data?.available === "number") boxes = info.data.available
    out.boxesLeft = boxes
    if (boxes > 0) {
      const open = await busyRetry(() => call("/lottery/blind-box/open", "POST"))
      out.status = open.status
      if (panelSucceeded(open)) {
        out.action = "box"
        const kind = open.data?.prize_kind
        const amount = Number(open.data?.prize_amount) || 0
        if (kind === "dedicated") out.boxDedicated = amount
        else out.boxBalance = amount
        out.boxesLeft =
          typeof open.data?.available === "number" ? open.data.available : Math.max(0, boxes - 1)
      } else if (open.reason === "BLIND_BOX_NO_CHANCE") {
        out.boxesLeft = 0
      } else {
        out.errors.push(open.message ?? `HTTP ${open.status}`)
      }
      return out
    }
  }

  if (tickets > 0 && !(dailyLimit > 0 && drawsToday >= dailyLimit)) {
    const draw = await busyRetry(() => call("/lottery/draw", "POST"))
    out.status = draw.status
    if (panelSucceeded(draw)) {
      out.action = "draw"
      const kind = draw.data?.prize_kind
      const amount = Number(draw.data?.prize_amount) || 0
      if (kind === "blind_box") out.blindTicket = 1
      else out.balance = amount
      out.ticketsLeft =
        typeof draw.data?.available_tickets === "number"
          ? draw.data.available_tickets
          : Math.max(0, tickets - 1)
      out.boxesLeft =
        typeof draw.data?.available_blind_boxes === "number"
          ? draw.data.available_blind_boxes
          : out.boxesLeft
    } else if (draw.reason === "LOTTERY_NO_TICKET") {
      out.ticketsLeft = 0
    } else if (draw.reason !== "LOTTERY_DAILY_LIMIT") {
      out.errors.push(draw.message ?? `HTTP ${draw.status}`)
    }
  }
  return out
}

export async function drainLottery(panelBase, token, ua, signal = AbortSignal.timeout(8000)) {
  let draws = 0
  let boxes = 0
  for (let i = 0; i < 20; i++) {
    let step
    try {
      step = await stepLottery(panelBase, token, ua, signal)
    } catch {
      break
    }
    if (!step?.statusKnown || step.errors?.length) break
    if (step.action === "box") boxes++
    else if (step.action === "draw") draws++
    else break
    if ((Number(step.ticketsLeft) || 0) <= 0 && (Number(step.boxesLeft) || 0) <= 0) break
  }
  if (!draws && !boxes) return null
  return { draws, boxes, message: `签到后清票：抽奖 ${draws} 次，盲盒 ${boxes} 个` }
}

function lotteryMessage(r) {
  if (!r || r.enabled === false) return ""
  if (r.action === "box") {
    const bal = r.boxBalance > 0 ? `${r.boxBalance} 额度` : ""
    const ded = r.boxDedicated > 0 ? `${r.boxDedicated} 专属额度` : ""
    const gain = [bal, ded].filter(Boolean).join(" + ")
    return `开盲盒${gain ? `得 ${gain}` : ""}`
  }
  if (r.action === "draw") {
    if (r.blindTicket > 0) return "转盘抽到盲盒次数+1"
    return r.balance > 0 ? `转盘抽到 ${r.balance} 额度` : ""
  }
  return ""
}

function lotteryWindow(data) {
  const tickets = Number(data?.available_tickets) || 0
  const boxes = Number(data?.available_blind_boxes) || 0
  const resetAt = typeof data?.reset_at === "string" ? data.reset_at : ""
  const totalTickets = Number(data?.total_tickets) || 0
  const parts = []
  if (tickets > 0) parts.push(`可抽 ${tickets} 次`)
  if (boxes > 0) parts.push(`待开盲盒 ${boxes} 个`)
  return {
    name: "转盘抽奖",
    display: parts.length ? parts.join(" · ") : `本周已抽完（共 ${totalTickets} 次）`,
    ...(resetAt ? { resetsAt: resetAt } : {}),
    aside: true,
  }
}

function readLotteryGate(directory) {
  const path = directory ? joinPath(directory, LOTTERY_GATE_FILE) : null
  if (!lotteryStores.has(path)) {
    const loading = (async () => {
      let entries = {}
      if (path) {
        try {
          const data = JSON.parse(await readFile(path, "utf8"))
          if (data && typeof data === "object" && !Array.isArray(data)) entries = data
        } catch {}
      }
      return { path, entries, accounts: new Map(), writing: Promise.resolve() }
    })()
    lotteryStores.set(path, loading)
  }
  return lotteryStores.get(path)
}

async function writeLotteryGate(store) {
  const path = store.path
  if (!path) return
  const text = JSON.stringify(store.entries)
  store.writing = store.writing.then(async () => {
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, text, { mode: 0o600 })
      await rename(tmp, path)
    } catch {
      // 写盘失败不影响额度展示
    } finally {
      await rm(tmp, { force: true }).catch(() => {})
    }
  })
  await store.writing
}

export async function tickLottery(
  input,
  providerId,
  auth,
  panelBase,
  ua,
  spent,
  signal = AbortSignal.timeout(3000),
) {
  if (!panelTokenOf(auth)) return null
  const store = await readLotteryGate(input?.directory ?? input?.worktree)
  const key = emailOf(auth) || apiKeyOf(auth) || "default"
  const previous = store.accounts.get(key) ?? Promise.resolve()
  const current = previous
    .catch(() => {})
    .then(() => runLotteryTick(store, key, input, providerId, auth, panelBase, ua, spent, signal))
  store.accounts.set(key, current)
  try {
    return await current
  } finally {
    if (store.accounts.get(key) === current) store.accounts.delete(key)
  }
}

async function runLotteryTick(store, key, input, providerId, auth, panelBase, ua, spent, signal) {
  let token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) return null

  const gate = store.entries
  if (signal.aborted) return gate[key]?.window ?? null
  const now = Date.now()
  const entry = gate[key] && typeof gate[key] === "object" ? { ...gate[key] } : {}
  const lastAt = Number(entry.at) || 0
  const lastSpent = Number(entry.spent)
  const spentNow = Number(spent)
  const pendingTickets = Number(entry.tickets) || 0
  const pendingBoxes = Number(entry.boxes) || 0
  const retries = Number(entry.retries) || 0

  const spentGrew = Number.isFinite(spentNow) && (!Number.isFinite(lastSpent) || spentNow > lastSpent + 1e-6)
  const hasPending = pendingTickets > 0 || pendingBoxes > 0

  if (!spentGrew && !hasPending) {
    const winAt = Number(entry.winAt) || 0
    if (entry.window && now - winAt < 30 * 60 * 1000) return entry.window
    let status
    try {
      status = await panelRequest(panelBase, "/lottery", { token, ua, signal })
    } catch {}
    const win =
      status && panelSucceeded(status) && status.data?.enabled !== false ? lotteryWindow(status.data) : null
    if (win) {
      entry.tickets = Number(status.data?.available_tickets) || 0
      entry.boxes = Number(status.data?.available_blind_boxes) || 0
      if (entry.tickets > 0 || entry.boxes > 0) entry.at = now
      entry.window = win
      entry.winAt = now
      gate[key] = entry
      await writeLotteryGate(store)
    }
    return win ?? entry.window ?? null
  }

  const gap = hasPending ? PENDING_MIN_GAP_MS : LOTTERY_MIN_GAP_MS
  if (now - lastAt < gap) return entry.window ?? null

  entry.at = now
  gate[key] = entry
  await writeLotteryGate(store)

  let step
  try {
    step = await stepLottery(panelBase, token, ua, signal)
  } catch {
    return entry.window ?? null
  }
  if (step.status === 401 && !step.action && !signal.aborted) {
    const renewed = await refreshPanelSession(panelBase, refreshTokenOf(auth), ua, signal)
    if (renewed) {
      await persistPanelSession(input, providerId, auth, renewed)
      token = renewed.accessToken
      try {
        step = await stepLottery(panelBase, token, ua, signal)
      } catch {}
    }
  }

  if (!step.statusKnown) return entry.window ?? null
  if (step.errors.length) {
    entry.tickets = Number(step.ticketsLeft) || 0
    entry.boxes = Number(step.boxesLeft) || 0
    await writeLotteryGate(store)
    return entry.window ?? null
  }

  const acted = step.action === "box" || step.action === "draw"
  const leftTickets = Number(step.ticketsLeft) || 0
  const leftBoxes = Number(step.boxesLeft) || 0

  entry.at = now
  entry.tickets = leftTickets
  entry.boxes = leftBoxes

  if (spentGrew && !acted && leftTickets === 0 && leftBoxes === 0 && retries < 1) {
    entry.retries = retries + 1
  } else {
    entry.retries = 0
    if (Number.isFinite(spentNow)) entry.spent = spentNow
  }

  const msg = lotteryMessage(step)
  let win
  if (msg) {
    win = { name: "转盘抽奖", display: msg, aside: true }
  } else if (leftTickets > 0 || leftBoxes > 0) {
    win = lotteryWindow({ available_tickets: leftTickets, available_blind_boxes: leftBoxes })
  } else {
    win = entry.window ?? null
  }
  if (win) {
    entry.window = win
    entry.winAt = now
  }
  gate[key] = entry
  await writeLotteryGate(store)
  return win ?? null
}

export function resetLotteryGateCache() {
  lotteryStores.clear()
}

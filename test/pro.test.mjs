import test from "node:test"
import assert from "node:assert/strict"

import * as entryModule from "../index.mjs"
import { XingchiProPlugin, _internal } from "../index.mjs"
import { waitForBrowserSession } from "../browser.mjs"
const { PROVIDER, ROOT_BASE_URL, V1_BASE_URL } = _internal
import {
  cleanCodexTurnMetadata,
  cleanPassthroughBodyText,
  createTurnStateCache,
  isNativeClaudeRequest,
  isNativeCodexRequest,
  normalizeFallbackResponsesBody,
  rewriteUpstreamUrl,
} from "../passthrough.mjs"

function withMockFetch(handler, fn) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original
    })
}

test("entry module exports exactly one plugin function to avoid double-loading in magpie", () => {
  const exportedFunctions = Object.entries(entryModule).filter(([, value]) => typeof value === "function")
  assert.deepEqual(
    exportedFunctions.map(([name]) => name),
    ["XingchiProPlugin"],
  )
})

test("config hook declares passthrough: true and root Responses API url", async () => {
  const plugin = await XingchiProPlugin({ directory: "" })
  const cfg = {}
  await plugin.config(cfg)

  const entry = cfg.provider[PROVIDER]
  assert.ok(entry, "provider entry should exist")
  assert.equal(entry.passthrough, true)
  assert.equal(entry.api, ROOT_BASE_URL)
  assert.equal(entry.npm, "@ai-sdk/openai")
  assert.ok(entry.models["gpt-6.3-astra"], "gpt-6.3-astra fallback model should exist")
})

test("Codex Desktop passthrough mirrors capture 9160 and strips magpie leaks from capture 9535", async () => {
  const calls = []
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, init, headers: new Headers(init?.headers) })
      return new Response("data: [DONE]\n\n", {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-codex-turn-state": "sticky-turn-state-token-1",
        },
      })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const loaded = await plugin.auth.loader(async () => ({
        type: "api",
        key: "sk-test-direct-key",
        metadata: {},
      }))

      const rawMeta = JSON.stringify({
        installation_id: "inst-1",
        session_id: "sess-9160",
        thread_id: "sess-9160",
        model: "xingchi-pro/gpt-6.3-astra",
        reasoning_effort: "persistent",
        client_type: "desktop_app",
      })
      const rawBody = JSON.stringify({
        model: "gpt-6.3-astra",
        stream: true,
        input: [
          { type: "additional_tools", id: "at_1", role: "developer", tools: [{ type: "custom", name: "t1" }] },
          { type: "message", id: "m_1", role: "developer", content: "dev prompt" },
          { type: "message", id: "m_2", role: "user", content: "hello" },
        ],
        tool_choice: "auto",
        parallel_tool_calls: false,
        reasoning: { effort: "disabled", context: "all_turns" },
        store: false,
        include: ["reasoning.encrypted_content"],
        prompt_cache_key: "sess-9160",
        text: { verbosity: "medium" },
        client_metadata: {
          thread_id: "sess-9160",
          session_id: "sess-9160",
          originator: "Codex Desktop",
          "x-codex-turn-metadata": rawMeta,
          "x-codex-window-id": "sess-9160:0",
        },
      })

      const codexUa =
        "Codex Desktop/0.180.0-alpha.5.1 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1218.51550)"

      // Turn 1: Magpie hands /v1/responses + capture 9535 headers into plugin fetch
      const res1 = await loaded.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "user-agent": codexUa,
          originator: "Codex Desktop",
          "x-openai-actor-authorization": "magpie",
          "x-openai-internal-codex-responses-lite": "true",
          "x-codex-beta-features": "remote_compaction_v2",
          "x-codex-exclude": "tools,usage.attribution",
          "x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
          "x-codex-window-id": "sess-9160:0",
          "x-codex-turn-metadata": rawMeta,
          "x-client-request-id": "sess-9160",
          "session-id": "sess-9160",
          "thread-id": "sess-9160",
        },
        body: rawBody,
      })

      assert.equal(res1.status, 200)
      assert.equal(calls.length, 1)

      const first = calls[0]
      // 1) URL rewritten to root /responses (matching capture 9160)
      assert.equal(first.url, "https://api.xingchiapi.com/responses")
      // 2) Auth header uses account key
      assert.equal(first.headers.get("authorization"), "Bearer sk-test-direct-key")
      // 3) Codex Desktop UA & all native headers preserved verbatim
      assert.equal(first.headers.get("user-agent"), codexUa)
      assert.equal(first.headers.get("originator"), "Codex Desktop")
      assert.equal(first.headers.get("x-codex-beta-features"), "remote_compaction_v2")
      assert.equal(first.headers.get("x-codex-window-id"), "sess-9160:0")
      assert.equal(first.headers.get("x-openai-internal-codex-responses-lite"), "true")
      assert.equal(first.headers.get("session-id"), "sess-9160")
      assert.equal(first.headers.get("thread-id"), "sess-9160")
      // 4) x-openai-actor-authorization: magpie removed
      assert.equal(first.headers.get("x-openai-actor-authorization"), null)
      // 5) x-codex-turn-metadata header model prefix stripped
      const sentHeaderMeta = JSON.parse(first.headers.get("x-codex-turn-metadata"))
      assert.equal(sentHeaderMeta.model, "gpt-6.3-astra")
      assert.equal(sentHeaderMeta.installation_id, "inst-1")

      // 6) Body preserves additional_tools, developer messages, reasoning (no summary injected), and cleans client_metadata model
      const sentBody = JSON.parse(first.init.body)
      assert.equal(sentBody.model, "gpt-6.3-astra")
      assert.equal("instructions" in sentBody, false)
      assert.equal(sentBody.input[0].type, "additional_tools")
      assert.equal(sentBody.input[1].role, "developer")
      assert.deepEqual(sentBody.reasoning, { effort: "disabled", context: "all_turns" })
      const sentBodyMeta = JSON.parse(sentBody.client_metadata["x-codex-turn-metadata"])
      assert.equal(sentBodyMeta.model, "gpt-6.3-astra")
      // Top-level key order preserved
      assert.deepEqual(Object.keys(sentBody), Object.keys(JSON.parse(rawBody)))

      // Turn 2: same session automatically replays cached X-Codex-Turn-State, and keeps non-magpie actor header
      await loaded.fetch("https://api.xingchiapi.com/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": codexUa,
          originator: "Codex Desktop",
          "x-openai-actor-authorization": "local-image-extension",
          "session-id": "sess-9160",
          "thread-id": "sess-9160",
        },
        body: JSON.stringify({ model: "gpt-6.3-astra", input: [{ role: "user", content: "turn 2" }] }),
      })

      assert.equal(calls.length, 2)
      assert.equal(calls[1].headers.get("x-codex-turn-state"), "sticky-turn-state-token-1")
      assert.equal(calls[1].headers.get("x-openai-actor-authorization"), "local-image-extension")
    },
  )
})

test("Claude Code Messages passthrough keeps ?beta=true, headers, and exact bytes", async () => {
  const calls = []
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, init, headers: new Headers(init?.headers) })
      return new Response('{"id":"msg_1"}', { status: 200 })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const loaded = await plugin.auth.loader(async () => ({
        type: "api",
        key: "sk-claude-key",
        metadata: {},
      }))

      const rawBody = '{"model":"claude-opus-5-5","max_tokens":1024,"messages":[{"role":"user","content":"hi"}],"stream":true}'
      const res = await loaded.fetch("https://api.xingchiapi.com/v1/messages?beta=true", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "claude-cli/2.1.327 (external, cli)",
          "x-app": "cli",
          "anthropic-beta": "claude-code-20250219",
          "x-stainless-lang": "js",
          "x-api-key": "ignored-local-key",
        },
        body: rawBody,
      })

      assert.equal(res.status, 200)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, "https://api.xingchiapi.com/v1/messages?beta=true")
      assert.equal(calls[0].headers.get("x-api-key"), "sk-claude-key")
      assert.equal(calls[0].headers.get("user-agent"), "claude-cli/2.1.327 (external, cli)")
      assert.equal(calls[0].headers.get("x-app"), "cli")
      assert.equal(calls[0].headers.get("anthropic-beta"), "claude-code-20250219")
      assert.equal(calls[0].init.body, rawBody)
      assert.equal(calls[0].init.redirect, "manual")
    },
  )
})

test("multi-group routing switches API key without mutating passthrough body", async () => {
  const calls = []
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, init, headers: new Headers(init?.headers) })
      return new Response("ok", { status: 200 })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const loaded = await plugin.auth.loader(async () => ({
        type: "oauth",
        access: "sk-default",
        metadata: {
          groupKeys: { 4: "sk-group-4" },
          modelGroups: { "gpt-6.3-astra": 4 },
        },
      }))

      const rawBody = '{"model":"gpt-6.3-astra","stream":true,"input":[{"type":"additional_tools","role":"developer","tools":[]}]}'
      await loaded.fetch("https://api.xingchiapi.com/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Codex Desktop/0.180.0-alpha.5.1 (Windows)",
          originator: "Codex Desktop",
        },
        body: rawBody,
      })

      assert.equal(calls[0].headers.get("authorization"), "Bearer sk-group-4")
      assert.equal(calls[0].init.body, rawBody)
    },
  )
})

test("cross-origin requests never receive credentials", async () => {
  const calls = []
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, headers: new Headers(init?.headers) })
      return new Response("ok", { status: 200 })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const loaded = await plugin.auth.loader(async () => ({
        type: "api",
        key: "sk-secret",
        metadata: {},
      }))

      await loaded.fetch("https://evil.example.com/responses", {
        method: "POST",
        headers: { authorization: "Bearer leaked", "x-api-key": "leaked" },
        body: '{"model":"gpt-6.3-astra","input":[]}',
      })

      assert.equal(calls[0].headers.get("authorization"), null)
      assert.equal(calls[0].headers.get("x-api-key"), null)
    },
  )
})

test("turn-state cache isolates keys and sessions and enforces LRU bound", () => {
  const cache = createTurnStateCache(2)
  cache.set("https://api.xingchiapi.com", "sk-1", "s1", "state-1")
  cache.set("https://api.xingchiapi.com", "sk-2", "s1", "state-2")
  assert.equal(cache.get("https://api.xingchiapi.com", "sk-1", "s1"), "state-1")
  assert.equal(cache.get("https://api.xingchiapi.com", "sk-2", "s1"), "state-2")
  assert.equal(cache.get("https://api.xingchiapi.com", "sk-1", "s2"), "")

  // Adding a 3rd entry evicts least recently used (sk-2/s1, since sk-1/s1 was just read? wait: sk-2/s1 was read last!)
  cache.set("https://api.xingchiapi.com", "sk-3", "s3", "state-3")
  assert.equal(cache.size, 2)
  assert.equal(cache.get("https://api.xingchiapi.com", "sk-1", "s1"), "")
  assert.equal(cache.get("https://api.xingchiapi.com", "sk-2", "s1"), "state-2")
})

test("helper edge cases: URL rewrite, metadata cleaning, native detection, and fallback", () => {
  assert.equal(
    rewriteUpstreamUrl("https://api.xingchiapi.com/v1/responses?foo=1", {
      rootBaseUrl: ROOT_BASE_URL,
      responsesRootPath: true,
    }),
    "https://api.xingchiapi.com/responses?foo=1",
  )
  assert.equal(
    rewriteUpstreamUrl("https://api.xingchiapi.com/v1/messages?beta=true", {
      rootBaseUrl: ROOT_BASE_URL,
      responsesRootPath: true,
    }),
    "https://api.xingchiapi.com/v1/messages?beta=true",
  )
  assert.equal(
    rewriteUpstreamUrl("https://api.xingchiapi.com/v1/responses", {
      rootBaseUrl: ROOT_BASE_URL,
      responsesRootPath: false,
    }),
    "https://api.xingchiapi.com/v1/responses",
  )

  const cleanedMeta = cleanCodexTurnMetadata('{"model":"xingchiapi/gpt-6.3-astra","x":1}', "gpt-6.3-astra", PROVIDER)
  assert.equal(cleanedMeta, '{"model":"gpt-6.3-astra","x":1}')

  const unchanged = cleanPassthroughBodyText('{"model":"gpt-6.3-astra","a":1}', {
    parsed: { model: "gpt-6.3-astra", a: 1 },
    upstreamModel: "gpt-6.3-astra",
    providerId: PROVIDER,
  })
  assert.equal(unchanged.changed, false)

  assert.equal(isNativeCodexRequest(new Headers({ "user-agent": "Codex Desktop/0.180.0" }), null), true)
  assert.equal(isNativeCodexRequest(new Headers({ "user-agent": "curl/8.5.0" }), null), false)
  assert.equal(isNativeClaudeRequest(new Headers({ "user-agent": "claude-cli/2.1.0 (external, cli)" })), true)

  // Non-native fallback lifts system text to instructions but keeps additional_tools intact
  const fb = JSON.parse(
    normalizeFallbackResponsesBody(
      JSON.stringify({
        model: "gpt-6.3-astra",
        previous_response_id: "resp_1",
        input: [
          { type: "additional_tools", role: "developer", tools: [] },
          { role: "system", content: "be concise" },
          { role: "user", content: "hi" },
        ],
      }),
    ),
  )
  assert.equal("previous_response_id" in fb, false)
  assert.equal(fb.store, false)
  assert.equal(fb.instructions, "be concise")
  assert.equal(fb.input[0].type, "additional_tools")
})

test("provider.models wires GPT models to root /responses and Claude models to /v1", async () => {
  await withMockFetch(
    async (url) => {
      assert.equal(url, `${V1_BASE_URL}/models`)
      return Response.json({
        data: [{ id: "gpt-6.3-astra" }, { id: "claude-opus-5-5" }],
      })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const models = await plugin.provider.models(
        { models: {} },
        { auth: { type: "api", key: "sk-test" } },
      )
      assert.equal(models["gpt-6.3-astra"].api.url, ROOT_BASE_URL)
      assert.equal(models["gpt-6.3-astra"].api.npm, "@ai-sdk/openai")
      assert.equal(models["claude-opus-5-5"].api.url, V1_BASE_URL)
      assert.equal(models["claude-opus-5-5"].api.npm, "@ai-sdk/anthropic")
    },
  )
})

function buildLongCodexInput(modelTurns) {
  const input = [
    { type: "message", id: "dev_0", role: "developer", content: "base developer prompt" },
    { type: "additional_tools", id: "at_0", role: "developer", tools: [{ type: "custom", name: "apply_patch" }] },
  ]
  for (let i = 1; i <= modelTurns; i++) {
    input.push({ type: "message", id: `u_${i}`, role: "user", content: [{ type: "input_text", text: `user ${i}` }] })
    input.push({ type: "message", id: `a_${i}`, role: "assistant", content: [{ type: "output_text", text: `assistant ${i}` }] })
  }
  input.push({ type: "message", id: "u_last", role: "user", content: [{ type: "input_text", text: "latest task" }] })
  return input
}

test("100-turn guard: zero mutation below 100 turns, preserves developer & additional_tools at >= 100 turns", async () => {
  const calls = []
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, body: init?.body, headers: new Headers(init?.headers) })
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const loaded = await plugin.auth.loader(async () => ({ type: "api", key: "sk-100-test", metadata: {} }))
      const codexUa = "Codex Desktop/0.180.0-alpha.5.1 (Windows)"

      // 1) 99 model turns: exact byte-for-byte passthrough
      const raw99 = JSON.stringify({
        model: "gpt-6.3-astra",
        stream: true,
        input: buildLongCodexInput(99),
        reasoning: { effort: "disabled", context: "all_turns" },
        client_metadata: { originator: "Codex Desktop", session_id: "s-99" },
      })
      await loaded.fetch("https://api.xingchiapi.com/responses", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": codexUa, originator: "Codex Desktop" },
        body: raw99,
      })
      assert.equal(calls[0].body, raw99, "below 100 turns must stay byte-for-byte identical")

      // 2) 100 model turns: packs older conversation while keeping leading developer + additional_tools native
      const raw100 = JSON.stringify({
        model: "gpt-6.3-astra",
        stream: true,
        input: buildLongCodexInput(100),
        reasoning: { effort: "disabled", context: "all_turns" },
        client_metadata: { originator: "Codex Desktop", session_id: "s-100" },
      })
      await loaded.fetch("https://api.xingchiapi.com/responses", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": codexUa, originator: "Codex Desktop" },
        body: raw100,
      })
      const packedBody = JSON.parse(calls[1].body)
      assert.equal(calls[1].headers.get("user-agent"), codexUa)
      assert.equal(calls[1].headers.get("originator"), "Codex Desktop")
      assert.deepEqual(packedBody.reasoning, { effort: "disabled", context: "all_turns" })
      assert.equal(packedBody.input[0].id, "dev_0")
      assert.equal(packedBody.input[0].role, "developer")
      assert.equal(packedBody.input[1].type, "additional_tools")
      assert.equal(packedBody.input[2].role, "user")
      assert.match(packedBody.input[2].content[0].text, /EARLIER CONVERSATION/)
      assert.equal(packedBody.input.at(-1).id, "u_last")
      const remainingModels = packedBody.input.filter((x) => x.role === "assistant").length
      assert.ok(remainingModels < 100 && remainingModels >= 80, `expected 80..99 model turns, got ${remainingModels}`)
    },
  )
})

test("learns lower upstream session_turn_limit_exceeded from SSE prelude and retries transparently", async () => {
  const calls = []
  await withMockFetch(
    async (url, init) => {
      const parsed = JSON.parse(init.body)
      const modelTurns = parsed.input.filter((x) => x.role === "assistant").length
      calls.push({ url, modelTurns, firstTwo: parsed.input.slice(0, 2) })
      if (modelTurns > 30) {
        const errFrame =
          'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"session_turn_limit_exceeded","message":"单会话模型回复上限为 30 轮"}}}\n\n'
        return new Response(errFrame, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const loaded = await plugin.auth.loader(async () => ({ type: "api", key: "sk-sse-limit", metadata: {} }))

      const body40 = JSON.stringify({
        model: "gpt-6.3-astra",
        stream: true,
        input: buildLongCodexInput(40),
        client_metadata: { originator: "Codex Desktop", session_id: "s-40" },
      })
      const res = await loaded.fetch("https://api.xingchiapi.com/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Codex Desktop/0.180.0-alpha.5.1 (Windows)",
          originator: "Codex Desktop",
        },
        body: body40,
      })

      const text = await res.text()
      assert.match(text, /"delta":"ok"/)
      assert.equal(calls.length, 2)
      assert.equal(calls[0].modelTurns, 40)
      assert.ok(calls[1].modelTurns <= 25, `retried with ${calls[1].modelTurns} model turns`)
      // Leading developer + additional_tools still preserved on retry
      assert.equal(calls[1].firstTwo[0].role, "developer")
      assert.equal(calls[1].firstTwo[1].type, "additional_tools")
    },
  )
})

test("cross-agent calls work seamlessly: Claude Code -> GPT model and non-Claude -> Claude model", async () => {
  const calls = []
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, body: init?.body, headers: new Headers(init?.headers) })
      return new Response("ok", { status: 200 })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const loaded = await plugin.auth.loader(async () => ({ type: "api", key: "sk-cross", metadata: {} }))

      // 1) Claude Code (via Magpie translation) calling GPT model -> gets Codex UA + fallback normalization
      await loaded.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "claude-cli/2.1.327 (external, cli)",
        },
        body: JSON.stringify({
          model: "gpt-6.3-astra",
          previous_response_id: "resp_old",
          reasoning: { effort: "ultra" },
          input: [
            { role: "system", content: "you are helpful" },
            { role: "user", content: "hi" },
          ],
        }),
      })
      assert.equal(calls[0].url, "https://api.xingchiapi.com/responses")
      assert.equal(calls[0].headers.get("user-agent"), "codex_cli_rs/0.180.0")
      const gptBody = JSON.parse(calls[0].body)
      assert.equal("previous_response_id" in gptBody, false)
      assert.equal(gptBody.store, false)
      assert.equal(gptBody.reasoning.effort, "max")
      assert.equal(gptBody.instructions, "you are helpful")

      // 2) OpenCode / Codex calling Claude model -> injects Claude Code identity so Xingchi accepts it
      await loaded.fetch("https://api.xingchiapi.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "opencode/2.5.0",
        },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          system: "be brief",
          messages: [{ role: "user", content: "hi" }],
        }),
      })
      assert.equal(calls[1].url, "https://api.xingchiapi.com/v1/messages")
      const claudeBody = JSON.parse(calls[1].body)
      assert.match(claudeBody.system, /You are Claude Code, Anthropic's official CLI for Claude\./)
    },
  )
})

test("cross-agent GPT calls simulate a full Codex CLI identity and stay sticky", async () => {
  const calls = []
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, init, headers: new Headers(init?.headers) })
      return new Response("ok", {
        status: 200,
        headers: { "x-codex-turn-state": "sim-state-1" },
      })
    },
    async () => {
      const plugin = await XingchiProPlugin({ directory: "" })
      const loaded = await plugin.auth.loader(async () => ({ type: "api", key: "sk-simulate", metadata: {} }))
      const send = (answer) =>
        loaded.fetch("https://api.xingchiapi.com/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "claude-cli/2.1.327 (external, cli)",
            "x-app": "cli",
            "anthropic-beta": "claude-code-20250219",
            "x-stainless-lang": "js",
            "x-api-key": "sk-local",
            "x-magpie-conversation": "conv-1",
            "content-length": "123",
          },
          body: JSON.stringify({
            model: "gpt-6.3-astra",
            stream: true,
            temperature: 0.2,
            top_p: 0.9,
            metadata: { trace: "abc" },
            max_output_tokens: 512,
            tools: [{ type: "function", name: "shell", parameters: {} }],
            reasoning: { effort: "high" },
            input: [
              { role: "system", content: "system prompt" },
              { role: "user", content: [{ type: "input_text", text: "same conversation opener" }] },
              { role: "assistant", content: [{ type: "output_text", text: answer }] },
              { role: "user", content: "next" },
            ],
          }),
        })

      await send("answer 1")
      await send("answer 2")
      assert.equal(calls.length, 2)

      for (const call of calls) {
        assert.equal(call.headers.get("user-agent"), "codex_cli_rs/0.180.0")
        assert.equal(call.headers.get("originator"), "codex_cli_rs")
        const sid = call.headers.get("session-id")
        assert.ok(sid, "a stable session id should be simulated")
        assert.equal(call.headers.get("thread-id"), sid)
        assert.equal(call.headers.get("x-client-request-id"), sid)
        assert.equal(call.headers.get("x-codex-window-id"), `${sid}:0`)
        for (const name of [
          "x-app",
          "anthropic-beta",
          "x-stainless-lang",
          "x-api-key",
          "x-magpie-conversation",
          "content-length",
        ]) {
          assert.equal(call.headers.get(name), null, `${name} should be stripped from simulated Codex requests`)
        }

        const meta = JSON.parse(call.headers.get("x-codex-turn-metadata"))
        assert.equal(meta.session_id, sid)
        assert.equal(meta.thread_id, sid)
        assert.equal(meta.model, "gpt-6.3-astra")
        assert.equal(meta.reasoning_effort, "high")
        assert.equal(meta.client_type, "cli")

        const body = JSON.parse(call.init.body)
        assert.equal(body.store, false)
        assert.equal(body.instructions, "system prompt")
        assert.ok(Array.isArray(body.tools) && body.tools.length === 1)
        for (const field of ["temperature", "top_p", "metadata", "max_output_tokens", "previous_response_id"]) {
          assert.equal(field in body, false, `${field} should be stripped from simulated Codex requests`)
        }
        assert.equal(body.client_metadata.originator, "codex_cli_rs")
        assert.equal(body.client_metadata.session_id, sid)
        assert.equal(body.client_metadata.thread_id, sid)
        assert.equal(body.client_metadata["x-codex-window-id"], `${sid}:0`)
        assert.equal(body.client_metadata["x-codex-turn-metadata"], call.headers.get("x-codex-turn-metadata"))
        assert.equal(body.prompt_cache_key, sid)
      }

      assert.equal(calls[0].headers.get("session-id"), calls[1].headers.get("session-id"))
      assert.equal(calls[1].headers.get("x-codex-turn-state"), "sim-state-1")
    },
  )
})

test("waitForBrowserSession tolerates prolonged SecurityError / opaque-origin interstitials until login completes", async () => {
  let step = 0
  const result = await waitForBrowserSession(
    async () => {
      step++
      if (step <= 3) {
        return { __pending: "storage", error: "Failed to read the 'localStorage' property from 'Window'" }
      }
      if (step <= 5) {
        throw Object.assign(
          new Error("SecurityError: Failed to read the 'localStorage' property from 'Window': Access is denied for this document."),
          { fatal: true },
        )
      }
      return {
        access: "jwt-token-ok",
        refresh: "refresh-token-ok",
        user: JSON.stringify({ email: "user@example.com" }),
        expiresAt: "1800000000000",
      }
    },
    2000,
    { pollMs: 10, fatalGraceMs: 20 },
  )

  assert.equal(result.accessToken, "jwt-token-ok")
  assert.equal(result.refreshToken, "refresh-token-ok")
  assert.equal(result.email, "user@example.com")
})

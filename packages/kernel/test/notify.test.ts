import { afterAll, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store } from "../src/store/store.ts"
import { deliverInbox } from "../src/supervisor/inbox-alerts.ts"
import { liveNotifier } from "../src/supervisor/notify.ts"
import { Supervisor } from "../src/supervisor/supervisor.ts"
import { FakeEngine } from "./fake-engine.ts"
import { fixture } from "./fixture.ts"

const base = mkdtempSync(join(tmpdir(), "holdco-notify-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const { company, cycle } = fixture(base)

test("missing credentials, transport errors and Telegram refusals leave the destination outstanding", async () => {
  const c = company("transport", (raw) => {
    raw["alerts"] = { channels: [{ type: "telegram", bot_token_env: "TEST_TOKEN", chat_id: "123" }] }
  })
  const request = spyOn(globalThis, "fetch").mockRejectedValue(new Error("disconnected"))
  try {
    const missing = liveNotifier(c.config, {})
    expect(await missing.send("warning", "test")).toEqual({ accepted: [] })
    expect(request).not.toHaveBeenCalled()
    const configured = liveNotifier(c.config, { TEST_TOKEN: "test" })
    expect(await configured.send("critical", "test")).toEqual({ accepted: [] })
    request.mockResolvedValueOnce(Response.json({ ok: false }))
    expect(await configured.send("critical", "test")).toEqual({ accepted: [] })
    request.mockResolvedValueOnce(Response.json({ ok: true }))
    expect(await configured.send("critical", "test")).toBeUndefined()
  } finally { request.mockRestore() }
})

test("an unavailable destination backs off and stops retrying an expired decision", async () => {
  const store = new Store(":memory:")
  const id = store.inboxAdd("issue", null, {}, 0, "urgent")
  const at: number[] = []
  const run = (minute: number) => deliverInbox(store, {
    send: async () => { at.push(minute); return { accepted: [] } }, heartbeat: async () => {},
  }, minute * 60_000, undefined, () => "urgent", () => "", false)
  try {
    for (let minute = 0; minute <= 124; minute++) await run(minute)
    expect(at).toEqual([0, 1, 3, 7, 15, 31, 63, 123])
    store.inboxDecide(id, "expired", "timeout", 125 * 60_000)
    await run(200)
    expect(at).toHaveLength(8)
    expect(store.getMeta("inbox:retries")).toBe("{}")
  } finally { store.close() }
})

test("overlapping ticks share an outstanding delivery and a concurrent decision stays closed", async () => {
  const c = company("overlap")
  const clock = { now: Date.UTC(2026, 11, 13, 8) }
  const store = Store.open(c.dir)
  const id = store.inboxAdd("issue", null, { title: "case-slow" }, clock.now, "urgent")
  const pending = Promise.withResolvers<void>()
  let attempts = 0
  const sup = new Supervisor({ companyRoot: c.dir, config: c.config, engines: new Map([["claude", new FakeEngine()]]),
    store, now: () => clock.now, log: () => {}, notifier: {
      heartbeat: async () => {},
      send: async (_, text) => {
        if (!text.includes("case-slow")) return
        attempts++
        await pending.promise
        return { accepted: [] }
      },
    } })
  try {
    await sup.boot()
    await sup.tick()
    await sup.tick()
    expect(attempts).toBe(1)
    expect(store.getMeta(`alerted:${id}`)).toBeUndefined()
    store.inboxDecide(id, "approved", "resolved", clock.now)
    pending.resolve()
    await sup.drain()
    await cycle(sup, clock, 1)
    expect(attempts).toBe(1)
    expect(store.inboxItem(id)?.status).toBe("approved")
    expect(store.getMeta("inbox:retries")).not.toContain(String(id))
  } finally { pending.resolve(); await sup.stop(); store.close() }
})

test("open decisions retry only failed destinations across restart, without resending answered items or early briefs", async () => {
  const c = company("deliver", (raw) => {
    raw["alerts"] = { channels: [{ type: "webhook", url_env: "ONE_URL" }, { type: "slack", webhook_env: "TWO_URL" }] }
  })
  const clock = { now: Date.UTC(2026, 11, 13, 8, 59) }
  const calls: { path: string; text: string; status: number }[] = []
  let offline = true
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      const { text } = await req.json() as { text: string }
      const status = offline && path === "/two" ? 503 : 200
      if (text.includes("case-")) calls.push({ path, text, status })
      return new Response("ok", { status })
    },
  })
  const env = { ONE_URL: new URL("one", server.url).href, TWO_URL: new URL("two", server.url).href }
  const open = () => {
    const store = Store.open(c.dir)
    store.setMeta("job:ceo", String(clock.now))
    const sup = new Supervisor({ companyRoot: c.dir, config: c.config, engines: new Map([["claude", new FakeEngine()]]),
      store, now: () => clock.now, notifier: liveNotifier(c.config, env), log: () => {} })
    return { store, sup }
  }
  const results = (name: string) => calls.filter((m) => m.text.includes(name)).map((m) => `${m.path} ${m.status}`)
  let { store, sup } = open()
  try {
    await sup.boot()
    const urgent = store.inboxAdd("issue", null, { title: "case-urgent" }, clock.now, "urgent")
    const routine = store.inboxAdd("issue", null, { title: "case-routine" }, clock.now)
    const answered = store.inboxAdd("issue", null, { title: "case-answered" }, clock.now)
    const closed = store.inboxAdd("issue", null, { title: "case-closed" }, clock.now, "urgent")
    await cycle(sup, clock, 1)
    expect(store.getMeta(`alerted:${urgent}`)).toBeUndefined()
    expect(store.inboxItem(routine)?.batched_at).toBeNull()
    expect(store.inboxItem(urgent)?.batched_at).toBeNull()
    expect(store.getMeta("inbox:retries")).not.toContain(env.ONE_URL)
    expect(results("case-urgent")).toEqual(["/one 200", "/two 503"])
    expect(results("case-routine")).toEqual(["/one 200", "/two 503"])
    await sup.stop()
    store.close()
    ;({ store, sup } = open())
    await sup.boot()
    offline = false
    store.inboxDecide(answered, "approved", "answered while offline", clock.now)
    store.inboxDecide(closed, "rejected", "already closed", clock.now)
    store.inboxAdd("issue", null, { title: "case-next" }, clock.now + 1)
    await cycle(sup, clock, 1, 30_000)
    expect(results("case-urgent")).toHaveLength(2)
    await cycle(sup, clock, 1, 30_000)
    expect(store.getMeta(`alerted:${urgent}`)).toBe("1")
    expect(store.inboxItem(urgent)?.batched_at).toBeNull()
    expect(store.inboxItem(routine)?.batched_at).toBe(clock.now)
    expect(store.getMeta("inbox:retries")).toBe("{}")
    expect(results("case-next")).toBeEmpty()
    await cycle(sup, clock, 1, 86_400_000)
    expect(results("case-next")).toEqual(["/one 200", "/two 200"])
    for (const id of ["case-urgent", "case-routine"]) expect(results(id)).toEqual(["/one 200", "/two 503", "/two 200"])
    for (const id of ["case-answered", "case-closed"]) expect(results(id)).toEqual(["/one 200", "/two 503"])
    expect(store.inboxOpen()).toHaveLength(3)
  } finally { await sup.stop(); store.close(); await server.stop(true) }
})

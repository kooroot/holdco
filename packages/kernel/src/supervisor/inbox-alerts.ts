/** Open decisions are their own durable queue. Only failed sends need retry data.
 * Rebuild messages from still-open rows so an answer or expiry cancels delivery. */
import type { InboxItem, Store } from "../store/store.ts"
import type { Notifier } from "./notify.ts"

interface Retry {
  at: number
  attempts: number
  accepted: string[]
}

interface Notice {
  items: InboxItem[]
  retry: Retry | undefined
}

const key = "inbox:retries"

export const deliverInbox = async (store: Store, notifier: Notifier, now: number, batchAt: number | undefined,
  urgent: (item: InboxItem) => string, brief: (items: InboxItem[]) => string | undefined, daily: boolean) => {
  const raw = store.getMeta(key)
  const retries: Record<number, Retry> = JSON.parse(raw ?? "{}")
  const items = store.inboxOpen()
  const open = new Set(items.map((i) => i.id))
  for (const id of Object.keys(retries)) if (!open.has(Number(id))) delete retries[Number(id)]
  if (raw && raw !== JSON.stringify(retries)) store.setMeta(key, JSON.stringify(retries))

  const groups = new Map<string, Notice>()
  for (const i of items) {
    const immediate = i.urgency === "urgent"
    if (immediate ? store.getMeta(`alerted:${i.id}`) === "1" :
      i.batched_at !== null || batchAt === undefined || i.created_at > batchAt) continue
    const retry = retries[i.id]
    if (retry && retry.at > now) continue
    // New requests must reach all destinations, even during a partial outage.
    const group = immediate ? `urgent:${i.id}` : retry ? JSON.stringify(retry) : "daily"
    const notice: Notice = groups.get(group) ?? { items: [], retry }
    notice.items.push(i)
    groups.set(group, notice)
  }
  if (daily && !groups.has("daily")) groups.set("daily", { items: [], retry: undefined })

  for (const { items, retry } of groups.values()) {
    const live = items.filter((i) => store.inboxItem(i.id)?.status === "open")
    if (items.length && !live.length) continue
    const first = live[0]
    const immediate = first?.urgency === "urgent"
    const text = immediate ? urgent(first) : brief(live)
    if (!text) continue
    const failure = await notifier.send(immediate ? "critical" : "info", text, retry?.accepted)
    if (!live.length) continue
    store.transaction(() => {
      for (const i of live) {
        delete retries[i.id]
        if (store.inboxItem(i.id)?.status !== "open") continue
        if (failure) {
          const attempts = (retry?.attempts ?? 0) + 1
          const delay = Math.min(60, 2 ** (attempts - 1)) * 60_000
          retries[i.id] = { attempts, at: now + delay, accepted: failure.accepted }
        } else if (immediate) store.setMeta(`alerted:${i.id}`, "1")
        else store.db.run("UPDATE inbox SET batched_at=? WHERE id=? AND status='open'", [now, i.id])
      }
      if (failure || retry) store.setMeta(key, JSON.stringify(retries))
    })
  }
}

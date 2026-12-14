/** Alerts (D15): Telegram, Slack or webhook, from company.yaml `alerts.channels`; plus the heartbeat ping. */
import type { CompanyConfig } from "../config/company.ts"
import { revision } from "../config/commit.ts"

export type Severity = "critical" | "warning" | "info"

export interface Notifier {
  /** On partial failure, return the destinations that already accepted the message. */
  send(severity: Severity, text: string, accepted?: readonly string[]): Promise<void | { accepted: string[] }>
  heartbeat(): Promise<void>
}

export const consoleNotifier: Notifier = {
  send: async (s, t) => console.log(`[${s}] ${t}`),
  heartbeat: async () => {},
}

export const liveNotifier = (config: CompanyConfig, env: Record<string, string | undefined> = process.env): Notifier => {
  const post = async (url: string | undefined, body: unknown, telegram = false) => {
    if (!url) return "not configured"
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
      if (!res.ok) return `HTTP ${res.status}`
      if (telegram && (await res.json() as { ok?: boolean }).ok !== true) return "message refused"
    } catch { return "no confirmation" } // Transport errors can contain a webhook URL or bot token.
  }
  return {
    async send(severity, text, accepted = []) {
      const line = `[${config.company.name}] ${severity.toUpperCase()}: ${text}`
      console.log(line)
      const delivered = new Set(accepted)
      let failed = false
      for (const ch of config.alerts.channels) {
        const id = revision(JSON.stringify(ch)) // configuration references only, never resolved credentials
        if (delivered.has(id)) continue
        let error: string | undefined
        if (ch.type === "telegram") {
          const token = env[ch.bot_token_env]
          error = await post(token ? `https://api.telegram.org/bot${token}/sendMessage` : undefined, { chat_id: ch.chat_id, text: line }, true)
        } else if (ch.type === "slack") {
          error = await post(env[ch.webhook_env], { text: line })
        } else {
          error = await post(env[ch.url_env], { severity, text, company: config.company.name })
        }
        if (!error) delivered.add(id)
        else {
          failed = true
          console.error(`alert delivery failed: ${ch.type} (${error})`)
        }
      }
      if (failed) return { accepted: [...delivered] }
    },
    async heartbeat() {
      const name = config.alerts.heartbeat_url_env
      const url = name === undefined ? undefined : env[name]
      if (!url) return
      try {
        await fetch(url, { method: "GET", signal: AbortSignal.timeout(10_000) })
      } catch {}
    },
  }
}

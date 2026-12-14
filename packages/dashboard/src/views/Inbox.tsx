import { useEffect, useState } from "react"
import { cx } from "zyzz"
import { style, vars } from "../../zyzz.config.ts"
import { ago, KIND_LABEL, left } from "../format.ts"
import { useAct, useSnapshot } from "../hooks.ts"
import { useOpenTicket, useSearchState } from "../nav.ts"
import { cn, Button, Card, Code, Empty, Head, Kv, Pill, VerdictPill, ui } from "../ui.tsx"
import { Prose } from "../ticket/Brief.tsx"
import { t, useLang, tx } from "../i18n.ts"

const st = {
  item: style({ display: "grid", gridTemplateColumns: "1fr auto", gap: "10px 16px !custom", padding: "14px 16px 14px 18px !custom", borderLeft: "3px solid transparent !custom", borderBottom: `1px solid ${vars.color.line} !custom`, backgroundColor: "surface", cursor: "pointer", ":last-child": { borderBottom: "none !custom" } }),
  urgent: style({ borderLeftColor: "signal" }),
  sel: style({ backgroundColor: "surface2" }),
  title: style({ fontWeight: 500 }),
  meta: style({ color: "muted", fontSize: "sm", marginTop: "2px !custom", display: "flex", gap: "10px !custom", flexWrap: "wrap" }),
  body: style({ gridColumn: "1 / -1", display: "grid", gap: "10px !custom" }),
  acts: style({ display: "flex", gap: "6px !custom", alignSelf: "start" }),
  soon: style({ color: "signal", fontWeight: 500 }),
  proposal: style({ backgroundColor: "surface2", borderRadius: "md", padding: "10px 12px !custom", fontSize: "13px !custom" }),
}

export const Inbox = () => {
  const q = useSnapshot()
  const act = useAct()
  const open = useOpenTicket()
  const [sel, setSel] = useState(0)
  const search = useSearchState()
  const [receipts, setReceipts] = useState<Record<number, { ref?: string; usd?: string }>>({})
  const [notes, setNotes] = useState<Record<number, string>>({})
  useLang()
  const S = q.data
  const items = [...(S?.inbox ?? [])].sort((a, b) => (a.urgency === b.urgency ? a.created_at - b.created_at : a.urgency === "urgent" ? -1 : 1))
  const cur = Math.min(sel, Math.max(0, items.length - 1)) // the list shrinks as items are decided
  const decide = (id: number, decision: "approved" | "rejected") => {
    const item = items.find((i) => i.id === id)
    if (!item) return
    const paid = decision === "approved" && item.needs_receipt
    const receipt = receipts[id]
    const amount = Number(receipt?.usd)
    if (paid && (!receipt?.ref?.trim() || !receipt.usd?.trim() || !Number.isFinite(amount) || amount < 0)) {
      setSel(items.indexOf(item))
      return
    }
    const title = String(item.payload["title"] ?? item.kind)
    if (decision === "rejected" && item.undo_on_reject && !confirm(t('Reject "{t}" and run the recorded undo now?', { t: title }))) return
    if (decision === "approved" && ["t3", "manual_action", "graduation"].includes(item.kind)) {
      const message = item.kind === "manual_action" ? 'Confirm you already performed "{t}"?' : 'Approve "{t}"?'
      if (!confirm(t(message, { t: title }))) return
    }
    void act({ kind: "inbox", id, decision, ...(paid && { receipt: { id: receipt!.ref!.trim(), amount_usd: amount } }), ...(notes[id] ? { note: notes[id] } : {}) }, t(decision === "approved" ? "Approved" : "Rejected."))
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return // Cmd+R / Ctrl+A reach the page before the browser acts on them
      if ((e.target as HTMLElement).matches("input, textarea, select") || !items.length || search.ticket || search.new) return
      if (e.key === "j" || e.key === "k") setSel((x) => Math.max(0, Math.min(items.length - 1, x + (e.key === "j" ? 1 : -1))))
      if (e.key === "a" || e.key === "r") { const it = items[cur]; if (it) decide(it.id, e.key === "a" ? "approved" : "rejected") }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })
  if (!S) return <Empty>{t("Loading…")}</Empty>
  const urgent = items.filter((i) => i.urgency === "urgent").length
  return (
    <>
      <Head title={t("Inbox")} lead={t("Items with a deadline can expire. Recovery items stay open until you decide.")} right={<span {...cn(ui.small(), ui.muted())}>{items.length ? (urgent ? t("{n} waiting, {u} urgent", { n: items.length, u: urgent }) : t("{n} waiting", { n: items.length })) : ""}</span>} />
      <Card>
        {!items.length ? <Empty title={t("Nothing waiting on you")}>{t("The company is working within its rules.")}</Empty> : items.map((i, idx) => {
          const tk = i.ticket; const p = i.proposal as { decision?: string; why_now?: string; expected_cost?: string; rollback_plan?: string; risk?: string; alternatives_rejected?: Array<string> } | null; const r = i.review as { decision?: string; reasoning?: string } | null; const v = i.verdict
          const exp = i.expires_at ? i.expires_at - S.now : null
          const openIt = idx === cur
          const proof = receipts[i.id]
          const paid = i.needs_receipt
          const missing = paid && (!proof?.ref?.trim() || !proof.usd?.trim() || !Number.isFinite(Number(proof.usd)) || Number(proof.usd) < 0)
          return (
            <div key={i.id} {...cx(st.item(), i.urgency === "urgent" && st.urgent(), openIt && st.sel())} onClick={(e) => { if ((e.target as HTMLElement).closest("button, a, input")) return; setSel(idx) }}>
              <div><div {...st.title()}>{tx(String(i.payload["title"] ?? t(KIND_LABEL[i.kind] ?? i.kind)))}</div><div {...st.meta()}><Pill tone={i.urgency === "urgent" ? "signal" : undefined}>{t(KIND_LABEL[i.kind] ?? i.kind)}</Pill><span>{t("{t} ago", { t: ago(S.now - i.created_at) })}</span>{exp !== null ? <span {...cn(ui.num(), exp < 6 * 3600000 && st.soon())}>{i.kind === "canary_sample" ? t("on_sample_timeout policy applies in {t}", { t: left(exp) }) : t("rejects itself in {t}", { t: left(exp) })}</span> : null}</div></div>
              <div {...st.acts()}><Button tone="ok" sm kbd="a" disabled={openIt && missing} onClick={() => decide(i.id, "approved")}>{t(paid ? "Record payment" : "Approve")}</Button><Button tone="bad" sm kbd="r" onClick={() => decide(i.id, "rejected")}>{t(i.undo_on_reject ? "Reject and undo" : "Reject")}</Button></div>
              {openIt ? (
                <div {...st.body()}>
                  {tk ? <Kv rows={[[t("Ticket"), <><a href="#" {...ui.link()} onClick={(e) => { e.preventDefault(); open(tk.id) }}><Code>{tk.id}</Code></a> {tx(tk.title)} <Pill>{tk.department}</Pill>{tk.action ? <> <Pill mono>{tk.action}</Pill></> : null}</>], [t("Goal"), <Prose text={tx(tk.goal)} />], ...(tk.branch ? [[t("Branch"), <Code>{tk.branch}</Code>] as [string, React.ReactNode]] : []), ...(v ? [[t("Verdict"), <><VerdictPill verdict={v.verdict} /> {t("{o}/4, {c} confidence — {s}", { o: v.overall, c: v.confidence, s: v.summary })}</>] as [string, React.ReactNode]] : [])]} /> : null}
                  {p ? <div {...st.proposal()}><b>{t("CEO proposes:")}</b> {p.decision}<br /><span {...ui.muted()}>{t("Why now:")}</span> {p.why_now}<br /><span {...ui.muted()}>{t("Cost:")}</span> {p.expected_cost} · <span {...ui.muted()}>{t("Rollback:")}</span> {p.rollback_plan} · <span {...ui.muted()}>{t("Risk:")}</span> {p.risk}{p.alternatives_rejected?.length ? <><br /><span {...ui.muted()}>{t("Rejected alternatives:")}</span> {p.alternatives_rejected.join("; ")}</> : null}</div> : null}
                  {r ? <div {...st.proposal()}><b>{t("COO {d}s:", { d: r.decision ?? "" })}</b> {r.reasoning}</div> : null}
                  {Object.entries(i.payload).filter(([k]) => !["title", "proposal", "review"].includes(k)).map(([k, val]) => <div key={k} {...ui.small()}><span {...ui.muted()}>{k}:</span> {typeof val === "string" ? tx(val) : JSON.stringify(val)}</div>)}
                  {paid ? <div {...ui.grid2()}>
                    <label>{t("Receipt ID")}<input {...ui.input()} value={proof?.ref ?? ""} onChange={(e) => setReceipts((all) => ({ ...all, [i.id]: { ...all[i.id], ref: e.target.value } }))} /></label>
                    <label>{t("Actual amount (USD)")}<input {...ui.input()} type="number" min="0" step="any" value={proof?.usd ?? ""} onChange={(e) => setReceipts((all) => ({ ...all, [i.id]: { ...all[i.id], usd: e.target.value } }))} /></label>
                  </div> : null}
                  <input {...ui.input()} value={notes[i.id] ?? ""} onChange={(e) => setNotes((n) => ({ ...n, [i.id]: e.target.value }))} placeholder={t("note (optional; goes to the ticket and the digest)")} />
                </div>
              ) : null}
            </div>
          )
        })}
      </Card>
    </>
  )
}

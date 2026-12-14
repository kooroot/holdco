import { lazyRouteComponent, Link, useLocation, useNavigate } from "@tanstack/react-router"
import { Suspense, useEffect, type ReactNode } from "react"
import { cx } from "zyzz"
import { style, vars } from "../zyzz.config.ts"
import { useSnapshot, useToastState } from "./hooks.ts"
import { usd, left } from "./format.ts"
import { useChatPanel, useNewTicket, useOpenTicket, useSearchState, VIEWS } from "./nav.ts"
import { Button, cn, Meter, ui, Empty } from "./ui.tsx"
import { t, useLang } from "./i18n.ts"

const Chat = lazyRouteComponent(() => import("./Chat.tsx"), "Chat")
const NewTicket = lazyRouteComponent(() => import("./ticket/NewTicket.tsx"), "NewTicket")
const Drawer = lazyRouteComponent(() => import("./ticket/Drawer.tsx"), "Drawer")

const st = {
  app: style({ display: "grid", gridTemplateColumns: "232px 1fr", minHeight: "100vh !custom", backgroundColor: "bg", color: "ink", fontFamily: "ui", fontSize: "md", lineHeight: 1.5, "@media (max-width: 900px)": { gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "auto 1fr" } }),
  rail: style({ position: "sticky", top: "0 !custom", height: "100vh !custom", borderRight: `1px solid ${vars.color.line} !custom`, backgroundColor: "surface", padding: "18px 12px !custom", display: "flex", flexDirection: "column", gap: "6px !custom", "@media (max-width: 900px)": { position: "static", height: "auto !custom", padding: "10px 12px !custom", flexDirection: "row", flexWrap: "wrap", alignItems: "center", borderRight: "none !custom", borderBottom: `1px solid ${vars.color.line} !custom` } }),
  brand: style({ display: "flex", alignItems: "baseline", gap: "10px !custom", padding: "4px 10px 14px !custom", "@media (max-width: 900px)": { padding: "0 10px !custom", marginRight: "auto !custom", minWidth: "0 !custom" } }),
  brandName: style({ fontSize: "17px !custom", fontWeight: 600, margin: "0 !custom", overflowWrap: "anywhere" }),
  rel: style({ fontFamily: "mono", fontSize: "12px !custom", color: "muted" }),
  nav: style({ display: "grid", gap: "2px !custom", "@media (max-width: 900px)": { display: "none" } }),
  viewPicker: style({ display: "none", "@media (max-width: 900px)": { display: "block", minHeight: "40px !custom", maxWidth: "100% !custom" } }),
  navLink: style({ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "sm", padding: "8px 10px !custom", borderRadius: "md", textDecoration: "none", color: "ink", ":hover": { backgroundColor: "surface2" } }),
  navActive: style({ backgroundColor: "kernelSoft", color: "kernel", fontWeight: 500 }),
  count: style({ fontFamily: "mono", fontSize: "11.5px !custom", padding: "1px 7px !custom", borderRadius: "pill", backgroundColor: "surface2", color: "muted" }),
  countHot: style({ backgroundColor: "signal", color: "white" }),
  foot: style({ marginTop: "auto !custom", padding: "10px !custom", display: "grid", gap: "sm", "@media (max-width: 900px)": { width: "100% !custom", gap: "xs", padding: "6px 10px !custom" } }),
  status: style({ display: "flex", alignItems: "center", gap: "sm", fontSize: "sm", color: "muted" }),
  dot: style({ width: "8px !custom", height: "8px !custom", borderRadius: "pill", backgroundColor: "muted", flex: "none" }),
  dotOn: style({ backgroundColor: "ok", boxShadow: `0 0 0 3px ${vars.color.okSoft}` }),
  dotOff: style({ backgroundColor: "bad" }),
  dotHold: style({ backgroundColor: "warn" }),
  main: style({ padding: "26px 32px 60px !custom", maxWidth: "1240px !custom", width: "100% !custom", minWidth: "0 !custom", overflowX: "auto", "@media (max-width: 900px)": { padding: "18px 16px 60px !custom" } }),
  mainChat: style({ "@media (min-width: 1280px)": { paddingRight: "472px !custom" } }),
  help: style({ position: "fixed", bottom: "12px !custom", right: "16px !custom", fontSize: "12px !custom", color: "muted", display: "flex", gap: "10px !custom", pointerEvents: "none", backgroundColor: "bg", padding: "4px 8px !custom", borderRadius: "md", opacity: 0.9, "@media (max-width: 900px)": { display: "none" } }),
  helpKbd: style({ fontFamily: "mono", padding: "0 5px !custom", border: `1px solid ${vars.color.lineStrong} !custom`, borderRadius: "sm" }),
}

const Count = ({ n, hot }: { n: number; hot?: boolean }) => (n === 0 ? null : <span {...cx(st.count(), hot && st.countHot())}>{n}</span>)

type QuotaItem = NonNullable<ReturnType<typeof useSnapshot>["data"]>["quotas"][number]
const shortWin = (label: string) => label.replace(/\s*\([^)]*\)\s*/g, "").replace("-hour", "h").replace("-day", "d").replace("weekly", "7d").trim()

const SidebarQuota = ({ q, now }: { q: QuotaItem; now: number }) => {
  const tip = q.verdict.reason ?? t("{e} plan limits · from {s}", { e: q.engine, s: q.source === "endpoint" ? t("the usage endpoint") : t("the last session") })
  const badge = q.verdict.kind !== "ok" ? ` · ${q.verdict.kind === "pause" ? t("paused") : t("pacing")}` : ""
  const grouped = new Map<string, Array<QuotaItem["windows"][number]>>()
  for (const w of q.windows) {
    const m = /\(([^)]+)\)/.exec(w.label)
    if (m) {
      const g = m[1] as string
      grouped.set(g, [...(grouped.get(g) ?? []), w])
    }
  }
  if (grouped.size > 0 && q.windows.length > 2) {
    return (
      <div title={tip} style={{ display: "grid", gap: 4 }}>
        <div {...cn(st.status(), ui.num())}>
          <span>{q.engine}{badge}</span>
        </div>
        {[...grouped.entries()].map(([group, ws]) => {
          const ordered = [...ws].sort((a, b) => (a.id.includes("5h") ? -1 : b.id.includes("5h") ? 1 : a.id.localeCompare(b.id)))
          const peak = Math.max(...ordered.map((w) => w.used_pct), 0)
          const groupTip = ordered.map((w) => `${group} ${shortWin(w.label)} ${Math.round(w.used_pct)}%${w.resets_at ? ` (↻ ${left(w.resets_at - now)})` : ""}`).join(" · ")
          return (
            <div key={group}>
              <div {...cn(st.status(), ui.num())} style={{ fontSize: "11.5px", gap: 6 }}>
                <span style={{ whiteSpace: "nowrap" }}>{group}</span>
                <span style={{ marginLeft: "auto", whiteSpace: "nowrap" }}>{ordered.map((w) => `${shortWin(w.label)} ${Math.round(w.used_pct)}%`).join(" · ")}</span>
              </div>
              <div style={{ marginTop: 2 }}><Meter ratio={peak / 100} tip={groupTip} /></div>
            </div>
          )
        })}
      </div>
    )
  }
  return (
    <div title={tip}>
      <div {...cn(st.status(), ui.num())}>
        <span style={{ whiteSpace: "nowrap" }}>{q.engine}{badge}</span>
        <span style={{ marginLeft: "auto", whiteSpace: "nowrap" }}>{q.windows.map((w) => `${shortWin(w.label)} ${Math.round(w.used_pct)}%`).join(" · ")}</span>
      </div>
      {q.windows.slice(0, 2).map((w) => <div key={w.id} style={{ marginTop: 3 }}><Meter ratio={w.used_pct / 100} tip={`${q.engine} ${w.label} · ${Math.round(w.used_pct)}%${w.resets_at ? ` · ↻ ${left(w.resets_at - now)}` : ""}`} /></div>)}
    </div>
  )
}

export const Shell = ({ children }: { children: ReactNode }) => {
  const q = useSnapshot()
  const S = q.data
  useLang()
  const alive = Boolean(S?.supervisor.alive)
  const held = Boolean(S?.interrupts.length)
  const toast = useToastState()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const search = useSearchState()
  const openTicket = useOpenTicket()
  const setNew = useNewTicket()
  const setChat = useChatPanel()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return // browser shortcuts (Cmd+1..9 tabs, Ctrl+N) are not ours
      if ((e.target as HTMLElement).matches("input, textarea, select")) return
      if (e.key === "Escape") { if (search.new) setNew(false); else if (search.ticket) openTicket(null); else if (search.chat) setChat(false); return }
      if (e.key === "n" && !search.new) { setNew(true); return }
      if (e.key === "c" && !search.new) { e.preventDefault(); setChat(!search.chat); return }
      const i = Number(e.key)
      if (i >= 1 && i <= VIEWS.length && !search.new) void navigate({ to: VIEWS[i - 1]![0], search: (prev: Record<string, unknown>) => prev })
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [search.new, search.ticket, search.chat, navigate, openTicket, setNew, setChat])

  const urgent = S?.inbox.filter((i) => i.urgency === "urgent").length ?? 0
  const blocked = S?.tickets.filter((t) => t.state === "blocked").length ?? 0
  const halted = S?.interrupts.some((i) => i.level === "L5") ?? false
  const ratio = S ? S.budget.spent_month / S.budget.monthly : 0
  const counts: Record<string, [number, boolean]> = {
    "/inbox": [S?.inbox.length ?? 0, urgent > 0],
    "/tickets": [S?.tickets.filter((t) => !["done", "declined", "rolled_back"].includes(t.state)).length ?? 0, blocked > 0],
    "/audit": [S?.audit.due ? (S.audit.sample.length ?? 0) : 0, (S?.audit.due ?? false) && (S?.audit.sample.length ?? 0) > 0], // a count only when the weekly audit is due: grading is calibration, not a queue
    "/releases": [S?.candidate ? 1 : 0, false],
    "/org": [S?.running.length ?? 0, false],
    "/controls": [S?.interrupts.length ?? 0, (S?.interrupts.length ?? 0) > 0],
  }
  return (
    <div {...st.app()}>
      <aside {...st.rail()}>
        <div {...st.brand()}><h1 {...st.brandName()}>{S?.company.name ?? "Holdco"}</h1><span {...st.rel()} title={S ? `holdco ${S.supervisor.build}` : undefined}>{S ? S.supervisor.release + (S.supervisor.candidate ? ` → ${S.supervisor.candidate}` : "") : ""}</span></div>
        <select {...cn(ui.input(), ui.select(), st.viewPicker())} aria-label={t("views")} value={pathname} onChange={(e) => {
          const view = VIEWS.find(([to]) => to === e.currentTarget.value)
          if (view) void navigate({ to: view[0], search: (prev: Record<string, unknown>) => prev })
        }}>
          {VIEWS.map(([to, label]) => <option key={to} value={to}>{t(label)}{counts[to]?.[0] ? ` (${counts[to][0]})` : ""}</option>)}
        </select>
        <nav {...st.nav()}>
          {VIEWS.map(([to, label]) => {
            const [n, hot] = counts[to] ?? [0, false]
            return <Link key={to} to={to} search={(prev: Record<string, unknown>) => prev} {...cx(st.navLink(), pathname === to && st.navActive())}>{t(label)}<Count n={n} hot={hot} /></Link>
          })}
        </nav>
        <Button tone="primary" kbd="n" onClick={() => setNew(true)} style={{ margin: "8px 10px 0" }}>{t("New ticket")}</Button>
        <Button kbd="c" onClick={() => setChat(!search.chat)} style={{ margin: "6px 10px 0" }}>{t("Ask the company")}</Button>
        <div {...st.foot()}>
          <div {...st.status()}><i {...cx(st.dot(), !alive && st.dotOff(), alive && held && st.dotHold(), alive && !held && st.dotOn())} /><span>{q.isError ? t("unreachable: {m}", { m: q.error.message }) : !S ? t("connecting…") : !S.supervisor.alive ? t("supervisor not running") : halted ? t("halted (L5)") : S.interrupts.length ? t("running · {n} interrupts", { n: S.interrupts.length }) : t("running · {n} sessions", { n: S.running.length })}</span></div>
          {S?.quotas.map((q) => <SidebarQuota key={q.engine} q={q} now={S.now} />)}
          {S?.budget.mode === "advisory"
            ? <div {...cn(st.status(), ui.num())} title={t("metered at API rates for comparison; the plan limits above are the cap")}>{t("{a} this month (API-rate equivalent)", { a: usd(S.budget.spent_month) })}</div>
            : <><div {...cn(st.status(), ui.num())}>{S ? t("{a} of {b} this month", { a: usd(S.budget.spent_month), b: usd(S.budget.monthly) }) : "—"}</div>
              <Meter ratio={ratio} tip={S ? `${usd(S.budget.spent_month)} / ${usd(S.budget.monthly)} · ${Math.round(ratio * 100)}%` : ""} /></>}
        </div>
      </aside>
      <main {...cx(st.main(), search.chat && st.mainChat())}>{q.isError && !S ? <Empty title={t("Dashboard unreachable")}>{q.error.message}</Empty> : children}</main>
      <Suspense fallback={<div role="status" {...ui.muted()}>{t("Loading…")}</div>}>
        {search.ticket ? <Drawer id={search.ticket} onClose={() => openTicket(null)} /> : null}
        {search.chat ? <Chat onClose={() => setChat(false)} /> : null}
        {search.new ? <NewTicket onClose={() => setNew(false)} /> : null}
      </Suspense>
      {toast ? <div {...cn(ui.toast(), toast.error && ui.toastErr())}>{toast.text}</div> : null}
      <div {...st.help()} style={search.chat ? { display: "none" } : undefined}><span><kbd {...st.helpKbd()}>n</kbd> {t("new ticket")}</span><span><kbd {...st.helpKbd()}>c</kbd> {t("ask")}</span><span><kbd {...st.helpKbd()}>a</kbd> {t("approve")}</span><span><kbd {...st.helpKbd()}>r</kbd> {t("reject")}</span><span><kbd {...st.helpKbd()}>1</kbd>–<kbd {...st.helpKbd()}>9</kbd> {t("views")}</span><span><kbd {...st.helpKbd()}>esc</kbd> {t("close")}</span></div>
    </div>
  )
}

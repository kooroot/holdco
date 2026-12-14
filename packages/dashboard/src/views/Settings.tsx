import { useEffect, useState } from "react"
import { toast, useAct, useSnapshot } from "../hooks.ts"
import { cn, Button, Card, Empty, Head, Meter, Pill, Td, Th, ui } from "../ui.tsx"
import { t, useLang, LANGS, setLang, type Lang } from "../i18n.ts"
import { ago, FAULT_TEXT, left, usd } from "../format.ts"
import { api, type Snapshot } from "../api.ts"
import { style } from "../../zyzz.config.ts"

const overAllocated = style({ color: "bad", fontSize: "sm" })

const CLASSES = ["core", "experiment", "maintenance", "brand"] as const
type Cls = (typeof CLASSES)[number]
const CLASS_LABEL: Record<Cls, string> = { core: "Core", experiment: "Experiment", maintenance: "Maintenance", brand: "Brand" }

/** Polling must not replace the version the Operator saw while typing. */
const VerifyCommand = ({ project, revision, act }: { project: Snapshot["projects"][number]; revision: string; act: ReturnType<typeof useAct> }) => {
  const [draft, setDraft] = useState<{ revision: string; value: string } | null>(null)
  const stale = draft && draft.revision !== revision
  const save = async () => {
    if (!draft || stale) return
    const verify = draft.value.trim()
    if (verify === project.verify_text || await act({ kind: "project_set", revision: draft.revision, id: project.id, verify }, t("{id} saved", { id: project.id }))) {
      setDraft((current) => current === draft ? null : current)
    }
  }
  return <div {...ui.row()}>
    <input {...ui.input()} value={draft?.value ?? project.verify_text} placeholder={t("none")} aria-label={`${project.id} · ${t("Verify command")}`}
      title={t("Runs without a shell; chain commands with &&. It must pass offline on a fresh checkout — no network, no live servers.")}
      onChange={(e) => setDraft({ revision: draft?.revision ?? revision, value: e.target.value })} onBlur={() => void save()} />
    {stale && <Button sm onClick={() => setDraft(null)}>{t("Reload")}</Button>}
  </div>
}

/** D70: the projects the company works on and the Operator's allocation — editable any time, each save committed. */
const Projects = ({ S, act }: { S: Snapshot; act: ReturnType<typeof useAct> }) => {
  const [allocation, setAllocation] = useState<{ revision: string; values: Record<string, string> } | null>(null)
  const shares = allocation?.values ?? Object.fromEntries(S.projects.map((p) => [p.id, String(Math.round(p.share * 100))]))
  const [add, setAdd] = useState<{ revision: string; path: string; cls: Cls; verify: string; create: boolean } | null>(null)
  const pct = (id: string) => Number(shares[id] ?? 0)
  const total = S.projects.reduce((a, p) => a + pct(p.id), 0)
  const dirty = S.projects.some((p) => Math.round(p.share * 100) !== pct(p.id))
  const spentTotal = S.projects.reduce((a, p) => a + p.spent_month, 0)
  const bad = total > 100 || S.projects.some((p) => !Number.isFinite(pct(p.id)) || pct(p.id) < 0)
  const remove = (p: Snapshot["projects"][number]) => {
    if (p.open > 0) {
      if (!confirm(t("{id} has {n} open tickets. Remove it anyway? They are declined; the repository is untouched.", { id: p.id, n: p.open }))) return
      void act({ kind: "project_remove", revision: S.settings.revision, id: p.id, force: true }, t("{id} removed", { id: p.id }))
    } else if (confirm(t("Remove {id} from the company? The repository is untouched.", { id: p.id }))) void act({ kind: "project_remove", revision: S.settings.revision, id: p.id }, t("{id} removed", { id: p.id }))
  }
  return (
    <Card pad><div {...ui.stack()}>
      <div><h3 {...ui.h3()}>{t("Projects & allocation")}</h3><p {...cn(ui.small(), ui.muted())} style={{ margin: "4px 0 0" }}>{S.budget.mode === "advisory" ? t("Share of effort per project. The CEO opens the next ticket where a project is under its share; a project far over its share waits while an under-share project has work; core is dispatched first. Change it whenever your priorities do.") : t("Share of effort per project — and of the monthly budget: a project that has spent its share gets no new session until next month or a bigger share. The CEO opens the next ticket where a project is under its share; core is dispatched first. Change it whenever your priorities do.")}</p></div>
      {S.projects.length ? <div style={{ overflowX: "auto" }}><table {...ui.table()}>
        <thead><tr><Th>{t("Project")}</Th><Th>{t("Class")}</Th><Th style={{ width: 90 }}>{t("Share %")}</Th><Th>{S.budget.mode === "advisory" ? t("This month · slice") : t("This month / cap")}</Th><Th>{t("Verify command")}</Th><Th>{t("Min tier")}</Th><Th /></tr></thead>
        <tbody>{S.projects.map((p) => {
          const actual = spentTotal > 0 ? p.spent_month / spentTotal : 0
          return <tr key={p.id}>
            <Td><div><strong>{p.id}</strong>{!p.exists ? <> <Pill tone="bad">{t("repository missing")}</Pill></> : null}</div><div {...cn(ui.small(), ui.muted(), ui.mono())}>{p.path}</div><div {...cn(ui.small(), ui.muted())}>{p.open ? t("{n} open", { n: p.open }) : t("nothing open")}{p.running ? ` · ${t("{n} running", { n: p.running })}` : ""}</div></Td>
            <Td><select {...cn(ui.input(), ui.select())} value={p.class} onChange={(e) => void act({ kind: "project_set", revision: S.settings.revision, id: p.id, class: e.target.value as Cls }, t("{id} saved", { id: p.id }))}>{CLASSES.map((c) => <option key={c} value={c}>{t(CLASS_LABEL[c])}</option>)}</select>{p.kill_criteria ? <div {...cn(ui.small(), ui.muted())} title={t("kill criteria")}>{p.kill_criteria}</div> : null}</Td>
            <Td><input {...ui.input()} type="number" min={0} max={100} value={shares[p.id] ?? ""} onChange={(e) => setAllocation({ revision: allocation?.revision ?? S.settings.revision, values: { ...shares, [p.id]: e.target.value } })} /></Td>
            <Td>{S.budget.mode === "advisory"
              ? <><div {...ui.num()}>{usd(p.spent_month)} · {Math.round(actual * 100)}%</div><Meter plain ratio={actual} tip={t("{p}% of this month's spend against a {s}% share", { p: Math.round(actual * 100), s: Math.round(p.share * 100) })} /></>
              : <><div {...ui.num()}>{usd(p.spent_month)} / {usd(p.cap_month)}</div><Meter ratio={p.cap_month > 0 ? Math.min(1, p.spent_month / p.cap_month) : p.spent_month > 0 ? 1 : 0} tip={`${usd(p.spent_month)} / ${usd(p.cap_month)} · ${p.cap_month > 0 ? Math.round((p.spent_month / p.cap_month) * 100) : 0}%`} /></>}<div {...cn(ui.small(), ui.muted())}>{p.capped && S.budget.mode !== "advisory" ? <Pill tone="warn">{t("capped: no new sessions this month")}</Pill> : spentTotal === 0 ? t("nothing spent yet") : actual > p.share + 0.1 ? t("over its share") : actual < p.share - 0.1 ? t("under its share") : t("on allocation")}</div></Td>
            <Td><VerifyCommand project={p} revision={S.settings.revision} act={act} /></Td>
            <Td><select {...cn(ui.input(), ui.select())} value={p.min_tier ?? ""} title={t("A floor under every action's tier in this project: T3 means you approve everything here, whatever the company-wide autonomy.")} onChange={(e) => void act({ kind: "project_set", revision: S.settings.revision, id: p.id, min_tier: (e.target.value || null) as "T0" | "T1" | "T2" | "T3" | null }, t("{id} saved", { id: p.id }))}><option value="">{t("company default")}</option>{(["T1", "T2", "T3"] as const).map((x) => <option key={x} value={x}>{x === "T3" ? t("T3 — you approve everything") : x === "T2" ? t("T2 — COO second key") : x}</option>)}</select></Td>
            <Td><Button sm tone="bad" onClick={() => remove(p)}>{t("Remove")}</Button></Td>
          </tr>
        })}</tbody>
      </table></div> : <p {...ui.muted()}>{t("No projects yet. Departments cannot work without one.")}</p>}
      <div {...ui.row()}>
        <span {...(bad ? overAllocated() : cn(ui.small(), ui.muted()))}>{t("Allocated: {n}% of 100", { n: total })}{total < 100 && !bad ? ` · ${t("{n}% unallocated", { n: 100 - total })}` : ""}</span>
        <Button tone="primary" disabled={!dirty || bad} onClick={() => void act({ kind: "project_shares", revision: allocation?.revision ?? S.settings.revision, shares: Object.fromEntries(S.projects.map((p) => [p.id, pct(p.id) / 100])) }, t("Allocation saved and committed")).then((ok) => { if (ok) setAllocation((current) => current === allocation ? null : current) })}>{t("Save allocation")}</Button>
        {allocation && <Button sm onClick={() => setAllocation(null)}>{t("Reload")}</Button>}
        <span style={{ marginLeft: "auto" }}><Button sm onClick={() => setAdd(add ? null : { revision: S.settings.revision, path: "", cls: "core", verify: "", create: false })}>{add ? t("Cancel") : t("Add a project")}</Button></span>
      </div>
      {add ? <div {...ui.stack()}>
        <div {...ui.grid2()} style={{ alignItems: "end" }}>
          <div {...ui.field()}><label {...ui.label()}>{t(add.create ? "Path of the new project" : "Path to a git repository")}<span {...ui.muted()}> · {t("absolute, ~/…, or relative to the company directory")}</span></label><input {...ui.input()} autoFocus value={add.path} placeholder={add.create ? "../my-new-project" : "../my-repo"} onChange={(e) => setAdd({ ...add, path: e.target.value })} /></div>
          <div {...ui.field()}><label {...ui.label()}>{t("Class")}</label><select {...cn(ui.input(), ui.select())} value={add.cls} onChange={(e) => setAdd({ ...add, cls: e.target.value as Cls })}>{CLASSES.map((c) => <option key={c} value={c}>{t(CLASS_LABEL[c])}</option>)}</select></div>
          <div {...ui.field()}><label {...ui.label()}>{t("Verify command")}<span {...ui.muted()}> · {t("optional")}</span></label><input {...ui.input()} value={add.verify} placeholder="bun test" onChange={(e) => setAdd({ ...add, verify: e.target.value })} /></div>
        </div>
        <div {...ui.row()}>
          <label {...ui.row()} style={{ gap: 6, cursor: "pointer" }}><input type="checkbox" checked={add.create} onChange={(e) => setAdd({ ...add, create: e.target.checked })} />{t("Create it: make the folder if it is missing and run git init")}</label>
          {add.create ? <span {...cn(ui.small(), ui.muted())}>{t("Files already in the folder go into the first commit. Refused inside another repository.")}</span> : null}
        </div>
        <div {...ui.row()}><Button tone="primary" disabled={!add.path.trim()} onClick={() => void act({ kind: "project_add", revision: add.revision, path: add.path.trim(), class: add.cls, verify: add.verify, ...(add.create ? { create: true } : {}) }, (r) => t(r["created"] ? "{id} created and registered — set its share above" : "{id} registered — set its share above", { id: String(r["id"]) })).then((r) => { if (r) setAdd((current) => current === add ? null : current) })}>{t(add.create ? "Create and register" : "Register")}</Button></div>
      </div> : null}
    </div></Card>
  )
}

const engineRow = style({ display: "grid", gridTemplateColumns: "136px 1fr auto !custom", gap: "md", alignItems: "center", paddingBlock: "8px !custom", borderTopWidth: "1px !custom", borderTopStyle: "solid", borderTopColor: "line" })
const failureBox = style({ whiteSpace: "pre-wrap", fontFamily: "mono", fontSize: "12px !custom", color: "bad", margin: "0 !custom" })
const STALE_MS = 12 * 3600_000

/**
 * The client (SDK and bundled CLI) each engine's sessions run on. A newer one is installed in the
 * company and kept only if the kernel's checks pass on it; a failed check puts the old one back
 * and its lines are shown here.
 */
const ENGINE_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity (agy)" }
type EngineName = "claude" | "codex" | "agy"

const Engines = ({ S, refresh }: { S: Snapshot; refresh: () => void }) => {
  const E = S.engine_clients
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ engine: string; text: string } | null>(null)
  const run = async (key: string, action: Parameters<typeof api.act>[0], engine?: string) => {
    setBusy(key)
    if (engine) setFailure(null)
    try {
      const r = await api.act(action)
      if (typeof r["note"] === "string") toast(r["note"])
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e)
      if (engine) setFailure({ engine, text })
      else toast(text, true)
    } finally {
      setBusy(null)
      refresh()
    }
  }
  // once per visit: ask the registry when the last answer is old
  useEffect(() => {
    if (E.rows.length > 0 && (E.checked_at === null || S.now - E.checked_at > STALE_MS)) void run("check", { kind: "engine_check" })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  if (E.rows.length === 0) return null
  return (
    <Card pad><div {...ui.stack()}>
      <div {...ui.row()} style={{ justifyContent: "space-between" }}>
        <div><h3 {...ui.h3()}>{t("Engines")}</h3><p {...cn(ui.small(), ui.muted())} style={{ margin: "4px 0 0" }}>{t("The Claude Code, Codex, and Antigravity (agy) clients sessions run on. An update is kept only if the kernel's sandbox and hook checks pass on it; otherwise the previous one is put back.")}</p></div>
        <Button sm disabled={busy !== null} onClick={() => void run("check", { kind: "engine_check" })}>{busy === "check" ? t("Checking…") : t("Check for updates")}</Button>
      </div>
      <div>
        {E.rows.map((r) => (
          <div key={r.engine} {...engineRow()}>
            <strong>{ENGINE_LABEL[r.engine] ?? r.engine}</strong>
            <div {...ui.small()}>
              <span {...ui.mono()}>{r.package} {r.version ?? "—"}</span>{" "}
              {r.from === "company" ? <Pill tone="kernel" title={t("Installed by this company; the kernel ships {v}", { v: r.shipped ?? "?" })}>{t("updated here")}</Pill> : r.from === "missing" ? <Pill tone="bad">{t("not installed")}</Pill> : null}{" "}
              {r.update ? <Pill tone="signal">{t("{v} available", { v: r.update })}</Pill> : r.latest ? <Pill tone="ok">{t("up to date")}</Pill> : null}
              {r.unverified ? <div {...ui.muted()}>{t("{v} is installed here but its checks have not passed, so it is not used.", { v: r.unverified })}</div> : null}
              {r.error ? <div {...ui.muted()}>{t("Could not check: {e}", { e: r.error })}</div> : null}
              {r.fault ? <div style={{ marginTop: 4 }}><Pill tone="bad">{t(FAULT_TEXT[r.fault.kind] ?? r.fault.kind)}</Pill> <span {...ui.muted()}>{r.fault.detail} — {t("Sessions on it wait and no ticket is charged an attempt. Next try {t}.", { t: r.fault.until <= S.now ? t("now") : t("in {t}", { t: left(Math.max(60_000, r.fault.until - S.now)) }) })}</span></div> : null}
            </div>
            <div {...ui.row()} style={{ gap: 6 }}>
              {r.fault ? <Button sm disabled={busy !== null} title={t("Start a session on this engine at the next tick instead of waiting. Use it after logging in again or adding credit.")} onClick={() => void run(`resume:${r.engine}`, { kind: "engine_resume", engine: r.engine as EngineName })}>{t("Try now")}</Button> : null}
              {r.update ? <Button sm tone="primary" disabled={busy !== null} onClick={() => void run(`update:${r.engine}`, { kind: "engine_update", engine: r.engine as EngineName, version: r.update as string }, r.engine)}>{busy === `update:${r.engine}` ? t("Installing and checking…") : t("Update to {v}", { v: r.update })}</Button> : null}
              {!r.update && r.engine === "agy" ? <Button sm disabled={busy !== null} title={t("Run `agy update` and re-check the kernel hook.")} onClick={() => void run(`update:${r.engine}`, { kind: "engine_update", engine: "agy" }, r.engine)}>{busy === `update:${r.engine}` ? t("Updating…") : t("Update")}</Button> : null}
              {(r.from === "company" || r.unverified) && r.update !== r.shipped ? <Button sm disabled={busy !== null} title={t("Remove this company's install; sessions go back to the client the kernel ships with.")} onClick={() => void run(`revert:${r.engine}`, { kind: "engine_revert", engine: r.engine as EngineName }, r.engine)}>{t("Back to {v}", { v: r.shipped ?? "?" })}</Button> : null}
            </div>
          </div>
        ))}
      </div>
      {E.available && E.available.length > 0 ? <div {...ui.row()} style={{ gap: 8 }}>
        <span {...cn(ui.small(), ui.muted())}>{t("Add engine:")}</span>
        {E.available.map((id) => <Button key={id} sm disabled={busy !== null} onClick={() => void run(`enable:${id}`, { kind: "engine_enable", engine: id as EngineName }, id)}>{busy === `enable:${id}` ? t("Enabling…") : t("Enable {name}", { name: ENGINE_LABEL[id] ?? id })}</Button>)}
      </div> : null}
      {failure ? <pre {...failureBox()}>{failure.text}</pre> : null}
      <div {...cn(ui.small(), ui.muted())}>{E.checked_at ? t("Checked {t} ago.", { t: ago(S.now - E.checked_at) }) : t("Not checked yet.")} {t("New sessions use an updated client right away; running ones finish on the one they started with.")}</div>
    </div></Card>
  )
}

export const Settings = () => {
  const q = useSnapshot()
  const act = useAct()
  const S = q.data
  const lang = useLang()
  const [draft, setDraft] = useState<{ revision: string; value: string } | null>(null)
  const [limits, setLimits] = useState<{ revision: string; values: { monthly: string; session: string; concurrent: string; attempts: string; timeout: string; batch: string; sample: string } } | null>(null)
  if (!S) return <Empty>{t("Loading…")}</Empty>
  const f = limits?.values ?? { monthly: String(S.settings.budget.monthly_usd), session: String(S.settings.budget.session_max_usd), concurrent: String(S.settings.runtime.max_concurrent_sessions), attempts: String(S.settings.runtime.max_attempts), timeout: S.settings.inbox.timeout, batch: S.settings.inbox.batch_at, sample: String(S.settings.audit_weekly_sample) }
  const strategy = draft?.value ?? S.settings.strategy
  const field = (k: keyof typeof f, label: string, hint?: string, type = "text") => <div {...ui.field()}><label {...ui.label()}>{label}{hint ? <span {...ui.muted()}> · {hint}</span> : null}</label><input {...ui.input()} type={type} value={f[k]} onChange={(e) => setLimits({ revision: limits?.revision ?? S.settings.revision, values: { ...f, [k]: e.target.value } })} /></div>
  return (
    <>
      <Head title={t("Settings")} lead={t("What the company is for and how much it may spend. Every save is committed to company.yaml or governance/strategy.md.")} />
      <div {...ui.stack()} style={{ marginBottom: 14 }}><Projects S={S} act={act} /></div>
      <div {...ui.stack()} style={{ marginBottom: 14 }}><Engines S={S} refresh={() => void q.refetch()} /></div>
      <div {...ui.grid2()}>
        <Card pad><div {...ui.stack()}>
          <div><h3 {...ui.h3()}>{t("Strategy")}</h3><p {...cn(ui.small(), ui.muted())} style={{ margin: "4px 0 0" }}>{t("The CEO reads this at every triage. Objectives, constraints, what not to do.")}</p></div>
          <textarea {...cn(ui.input(), ui.textarea())} style={{ minHeight: 320, fontFamily: "var(--mono, ui-monospace)", fontSize: 12.5 }} value={strategy} onChange={(e) => setDraft({ revision: draft?.revision ?? S.settings.strategy_revision, value: e.target.value })} />
          <div {...ui.row()}><Button tone="primary" onClick={() => void act({ kind: "strategy", revision: draft?.revision ?? S.settings.strategy_revision, strategy }, t("Strategy saved and committed")).then((ok) => { if (ok) setDraft((current) => current === draft ? null : current) })}>{t("Save strategy")}</Button>{draft && <Button onClick={() => setDraft(null)}>{t("Reload")}</Button>}</div>
        </div></Card>
        <Card pad><div {...ui.stack()}>
          <h3 {...ui.h3()}>{t("Budget & limits")}</h3>
          <div {...ui.grid2()}>{field("monthly", S.budget.mode === "advisory" ? t("Monthly budget (USD, comparison only on subscription logins)") : t("Monthly budget (USD)"), undefined, "number")}{field("session", t("Per-session cap (USD)"), undefined, "number")}{field("concurrent", t("Max concurrent sessions"), undefined, "number")}{field("attempts", t("Max attempts per ticket"), undefined, "number")}{field("timeout", t("Inbox timeout"), t("e.g. 48h"))}{field("batch", t("Routine digest at"), "HH:MM")}{field("sample", t("Audit sample per week"), undefined, "number")}</div>
          <div {...ui.row()}><Button tone="primary" onClick={() => void act({ kind: "settings", revision: limits?.revision ?? S.settings.revision, budget: { monthly_usd: Number(f.monthly), session_max_usd: Number(f.session) }, runtime: { max_concurrent_sessions: Number(f.concurrent), max_attempts: Number(f.attempts) }, inbox: { timeout: f.timeout.trim(), batch_at: f.batch.trim() }, audit_weekly_sample: Number(f.sample) }, t("Limits saved and committed")).then((ok) => { if (ok) setLimits((current) => current === limits ? null : current) })}>{t("Save limits")}</Button>{limits && <Button onClick={() => setLimits(null)}>{t("Reload")}</Button>}</div>
        </div></Card>
        <Card pad><div {...ui.stack()}>
          <h3 {...ui.h3()}>{t("Dashboard")}</h3>
          <div {...ui.field()}><label {...ui.label()}>{t("Language")}<span {...ui.muted()}> · {t("Shown in this browser only.")}</span></label><select {...cn(ui.input(), ui.select())} value={lang} onChange={(e) => setLang(e.target.value as Lang)}>{LANGS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
        </div></Card>
      </div>
    </>
  )
}

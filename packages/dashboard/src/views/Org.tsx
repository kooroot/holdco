import { Fragment, type ReactNode } from "react"
import { cx } from "zyzz"
import { style, vars } from "../../zyzz.config.ts"
import { useAct, useSnapshot } from "../hooks.ts"
import type { Snapshot } from "../api.ts"
import { Button, Empty, Head, Pill, ui } from "../ui.tsx"
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger } from "../components/ui/select.tsx"
import { t, useLang } from "../i18n.ts"

const st = {
  chart: style({ display: "grid", gap: "0 !custom", justifyItems: "center" }),
  row: style({ display: "flex", gap: "12px !custom", justifyContent: "center", flexWrap: "wrap" }),
  depts: style({ alignItems: "stretch" }),
  connector: style({ width: "2px !custom", height: "22px !custom", backgroundColor: "lineStrong" }),
  seat: style({
    backgroundColor: "surface",
    border: `1px solid ${vars.color.line} !custom`,
    borderRadius: "lg",
    padding: "12px 14px !custom",
    width: "240px !custom",
    minWidth: "220px !custom",
    maxWidth: "260px !custom",
    boxSizing: "border-box",
    display: "grid",
    gap: "6px !custom",
    alignContent: "start",
  }),
  human: style({ borderColor: "signal", borderWidth: "2px !custom" }),
  exec: style({ borderColor: "kernel" }),
  judge: style({ borderStyle: "dashed", borderColor: "kernel" }),
  who: style({ fontWeight: 600 }),
  what: style({ fontSize: "12.5px !custom", color: "muted", lineHeight: 1.4 }),
  acts: style({ display: "flex", flexWrap: "wrap", gap: "4px !custom", marginTop: "2px !custom" }),
  actTag: style({ fontFamily: "mono", fontSize: "10.5px !custom", padding: "1px 6px !custom", backgroundColor: "surface2", borderRadius: "sm", color: "muted" }),
  providerTag: style({
    fontFamily: "mono",
    fontSize: "10px !custom",
    fontWeight: 700,
    padding: "1px 5px !custom",
    borderRadius: "sm",
    backgroundColor: "surface2",
    color: "muted",
    flex: "none",
    textTransform: "uppercase",
    letterSpacing: "0.02em",
  }),
  modelText: style({
    fontFamily: "mono",
    fontSize: "12px !custom",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  effortBadge: style({
    fontFamily: "mono",
    fontSize: "10.5px !custom",
    color: "muted",
    marginTop: "2px !custom",
  }),
}

const PROVIDER_META: Record<string, { label: string; badge: string; order: number }> = {
  claude: { label: "Claude Code", badge: "claude", order: 0 },
  codex: { label: "OpenAI Codex", badge: "codex", order: 1 },
  agy: { label: "Antigravity (agy)", badge: "agy", order: 2 },
}

const providerLabel = (id: string) => PROVIDER_META[id]?.label ?? id
const providerBadge = (id: string) => PROVIDER_META[id]?.badge ?? id

const EFFORT_RANK: Record<string, number> = { persistent: 6, ultra: 5, max: 5, xhigh: 4, high: 3, medium: 2, low: 1 }
const CODEX_TIER_RANK: Record<string, number> = { astra: 4, sol: 3, terra: 2, luna: 1 }
const CLAUDE_RANK: Record<string, number> = { fable: 4, opus: 3, sonnet: 2, haiku: 1 }
const AGY_FAMILY_RANK: Record<string, number> = { neon: 5, hydrogen: 4, carbon: 3, orchestrator: 2, opus: 1, sonnet: 0 }

const parseVer = (name: string): [number, number] => {
  const m = /(?:^|-)(\d+)(?:[.-](\d+))?(?=-|$)/.exec(name)
  return m ? [Number(m[1] ?? 0), Number(m[2] ?? 0)] : [-1, -1]
}
const cmpVerDesc = (a: string, b: string): number => {
  const [amaj, amin] = parseVer(a)
  const [bmaj, bmin] = parseVer(b)
  return bmaj !== amaj ? bmaj - amaj : bmin - amin
}
const effortRank = (name: string): number => {
  const m = /-(persistent|ultra|max|xhigh|high|medium|low)$/i.exec(name)
  return m ? (EFFORT_RANK[m[1]!.toLowerCase()] ?? 0) : 0
}

/** Sort each provider's models newest & flagship-first so the latest releases sit at the top. */
const sortModels = (engine: string, list: ReadonlyArray<string>): Array<string> => {
  const copy = [...list]
  if (engine === "claude") {
    return copy.sort((a, b) => (CLAUDE_RANK[b] ?? 0) - (CLAUDE_RANK[a] ?? 0) || cmpVerDesc(a, b) || a.localeCompare(b))
  }
  if (engine === "codex") {
    const tier = (m: string) => {
      for (const [k, r] of Object.entries(CODEX_TIER_RANK)) if (m.includes(k)) return r
      return 0
    }
    return copy.sort((a, b) => cmpVerDesc(a, b) || tier(b) - tier(a) || effortRank(b) - effortRank(a) || a.localeCompare(b))
  }
  if (engine === "agy") {
    const isGemini = (m: string) => /^gemini/i.test(m)
    const family = (m: string) => {
      for (const [k, r] of Object.entries(AGY_FAMILY_RANK)) if (m.includes(k)) return r
      return -1
    }
    return copy.sort((a, b) => {
      if (isGemini(a) !== isGemini(b)) return isGemini(a) ? -1 : 1
      return cmpVerDesc(a, b) || family(b) - family(a) || effortRank(b) - effortRank(a) || a.localeCompare(b)
    })
  }
  return copy.sort((a, b) => cmpVerDesc(a, b) || a.localeCompare(b))
}

interface ModelSelectProps {
  org: Snapshot["org"]
  revision: string
  role: string
  current: string
  act: ReturnType<typeof useAct>
}

/** Kept at module scope so snapshot polling never unmounts/remounts an open Select menu. */
const ModelSelect = ({ org, revision, role, current, act }: ModelSelectProps) => {
  const parts = current.split(":")
  const currentEngine = parts[0] ?? ""
  const currentModel = parts[1] ?? ""
  const base = `${currentEngine}:${currentModel}`
  const effort = parts[2]

  const engines = [...new Set([...org.engines, ...(currentEngine ? [currentEngine] : [])])]
    .sort((a, b) => (PROVIDER_META[a]?.order ?? 99) - (PROVIDER_META[b]?.order ?? 99))

  const groups = engines
    .map((engine) => {
      const raw = [...(org.models[engine] ?? [])]
      if (engine === currentEngine && currentModel && !raw.includes(currentModel)) raw.push(currentModel)
      return { engine, label: providerLabel(engine), items: sortModels(engine, raw) }
    })
    .filter((g) => g.items.length > 0)

  const onSelect = (value: string) => {
    if (value === base) return
    const next = value + (effort && value.startsWith("codex:") ? `:${effort}` : "")
    void act({ kind: "role_set", revision, role, assignment: next }, `${role} → ${next}`)
  }

  return (
    <div style={{ minWidth: 0 }}>
      <Select value={base} onValueChange={onSelect}>
        <SelectTrigger aria-label={`${role} model`}>
          <span {...st.providerTag()}>{providerBadge(currentEngine)}</span>
          <span {...st.modelText()}>{currentModel || base}</span>
        </SelectTrigger>
        <SelectContent>
          {groups.map((g, idx) => (
            <Fragment key={g.engine}>
              {idx > 0 ? <SelectSeparator /> : null}
              <SelectGroup>
                <SelectLabel>{g.label}</SelectLabel>
                {g.items.map((model) => {
                  const val = `${g.engine}:${model}`
                  const why = org.unavailable[val]
                  return (
                    <SelectItem key={val} value={val} disabled={why !== undefined && val !== base} title={why}>
                      {why ? `${model} — ${t("needs a newer Codex client")}` : model}
                    </SelectItem>
                  )
                })}
              </SelectGroup>
            </Fragment>
          ))}
        </SelectContent>
      </Select>
      {effort ? <div {...st.effortBadge()}>{effort}</div> : null}
    </div>
  )
}

interface SeatProps {
  cls?: { className: string }
  who: string
  what: ReactNode
  role?: string
  current?: string | undefined
  org?: Snapshot["org"]
  revision?: string
  act?: ReturnType<typeof useAct>
  extra?: ReactNode
}

const Seat = ({ cls, who, what, role, current, org, revision, act, extra }: SeatProps) => (
  <div className={cls ? `${st.seat().className} ${cls.className}` : st.seat().className}>
    <div {...st.who()}>{who}</div>
    <div {...st.what()}>{what}</div>
    {role && current && org && revision && act ? <ModelSelect org={org} revision={revision} role={role} current={current} act={act} /> : null}
    {extra}
  </div>
)

export const Org = () => {
  const q = useSnapshot()
  const act = useAct()
  const S = q.data
  useLang()
  if (!S) return <Empty>{t("Loading…")}</Empty>
  const o = S.org
  const rev = S.settings.revision
  const live = (kind: string) => { const n = S.running.filter((r) => r.kind === kind).length; return n ? <Pill tone="kernel">{t("{n} live", { n })}</Pill> : null }
  const availableEngines = S.engine_clients.available ?? []
  const verif = S.budget.shares.find((x) => x.department === "verification")
  return (
    <>
      <Head
        title={t("Organization")}
        lead={t("Who reports to whom, what each seat runs on, and what it is allowed to do. Change a model here; company.yaml is committed.")}
        right={availableEngines.length > 0 ? <div {...ui.row()} style={{ gap: 6 }}>{availableEngines.map((id) => <Button key={id} sm onClick={() => void act({ kind: "engine_enable", engine: id as "claude" | "codex" | "agy" }, t("Enable {name}", { name: providerLabel(id) }))}>{t("Enable {name}", { name: providerLabel(id) })}</Button>)}</div> : undefined}
      />
      <div {...st.chart()}>
        <div {...st.row()}><Seat cls={st.human()} who={t("You · Operator")} what={t("company.yaml, approvals, weekly grading, interrupts")} /></div>
        <div {...st.connector()} />
        <div {...st.row()}>
          {o.executive !== "none" ? <Seat cls={st.exec()} who="CEO" what={t("triage, proposals, allocation")} role="ceo" current={o.roles["ceo"]} org={o} revision={rev} act={act} extra={live("ceo")} /> : null}
          {o.executive === "ceo+coo" ? <Seat cls={st.exec()} who="COO" what={t("second key: reviews every T2/T3 proposal")} role="coo" current={o.roles["coo"]} org={o} revision={rev} act={act} extra={live("coo")} /> : null}
          <Seat cls={st.judge()} who={t("Verification")} what={t("judges every ticket · {p}% of share used", { p: ((verif?.ratio ?? 0) * 100).toFixed(0) })} role="verification" current={o.roles["verification"]} org={o} revision={rev} act={act} extra={live("verification")} />
          {o.improvement ? <Seat cls={st.exec()} who={t("Improvement")} what={t("changes the organization through candidate releases")} role="improvement" current={o.roles["improvement"]} org={o} revision={rev} act={act} extra={live("improvement")} /> : null}
        </div>
        <div {...st.connector()} />
        <div {...cx(st.row(), st.depts())}>{o.departments.map((d) => <Seat key={d.id} who={d.id} what={t("{n} open tickets · {p}% of budget", { n: d.open, p: (d.share * 100).toFixed(0) })} role={`senior@${d.id}`} current={o.by_department[d.id] ?? d.senior} org={o} revision={rev} act={act} extra={<>{d.running ? <Pill tone="kernel">{t("{n} live", { n: d.running })}</Pill> : null}<div {...st.acts()}>{d.actions.map((a) => <span key={a} {...st.actTag()}>{a}</span>)}</div></>} />)}</div>
        {o.juniors ? <><div {...st.connector()} /><div {...st.row()}><Seat who={t("Junior workers")} what={t("one brief each, no company tools")} role="junior_worker" current={o.roles["junior_worker"]} org={o} revision={rev} act={act} extra={live("junior_worker")} /><Seat who={t("Junior readers")} what={t("read-only, cheapest model")} role="junior_reader" current={o.roles["junior_reader"]} org={o} revision={rev} act={act} extra={live("junior_reader")} /></div></> : null}
      </div>
    </>
  )
}

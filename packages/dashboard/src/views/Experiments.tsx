import type { Snapshot } from "../api.ts"
import { ago, clock, STATE_LABEL, usd } from "../format.ts"
import { t, tx } from "../i18n.ts"
import { useOpenTicket } from "../nav.ts"
import { Button, Card, Code, cn, Kv, Pill, ui } from "../ui.tsx"

type Experiment = Snapshot["swarms"][number]

const states: Record<string, string> = {
  investigating: "Reviewing hypotheses", closed: "No selection", working: "Experiment open", stopped: "Experiment stopped",
  unreleased: "Awaiting release", canary: "In canary", withdrawn: "Candidate withdrawn",
  awaiting: "Awaiting follow-up", baseline: "First measurement", observed: "Follow-up recorded", no_sample: "No matching sample",
  missing: "Measurement missing",
}

const scopeLabel = (r: Experiment) => {
  const [dept, action, reason] = r.scope.split("/")
  if (r.kind === "growth") return t("{project} · milestone #{id}", { project: action!, id: reason! })
  const issue = reason === "check" ? "Check failure" : reason === "blocked" ? "Blocked work" : "Verification rejection"
  return `${t(issue)} · ${action ?? dept}`
}

const Result = ({ outcome: o, kind, ticket_id }: Experiment) => {
  if (o.before === null && o.after === null) return null
  const unit = o.unit === "%" || o.unit === "percent" ? "%" : o.unit ? ` ${o.unit}` : ""
  const sample = (n: number | null, total: number | null) => n === null ? "—" : total === null ? `${n}${unit}` : `${n}/${total}`
  return <div>
    <div {...ui.row()}>
      <span {...cn(ui.small(), ui.muted())}>{kind === "growth" ? o.name : t("Affected tickets")}</span>
      <strong {...ui.num()}>{sample(o.before, o.before_n)}{o.status === "baseline" || !ticket_id ? "" : " → " + sample(o.after, o.after_n)}</strong>
      {o.goal !== null && <span {...cn(ui.small(), ui.muted())}>{t("Target {value}", { value: sample(o.goal, null) })}</span>}
      {o.release && <Code>{o.release}</Code>}
    </div>
    {o.observed_at !== null && <div {...cn(ui.small(), ui.muted())}>{o.source} · {clock(o.observed_at)}</div>}
  </div>
}

const FollowUp = ({ follow_up: check, outcome }: Experiment) => {
  if (!check || outcome.status === "stopped") return null
  const late = check.result === "missing" && outcome.status !== "missing"
  return <div {...cn(ui.small(), ui.muted())}>
    {check.due_at === null ? t("Check {hours}h after delivery", { hours: check.after_hours }) :
      t("Check due {time}", { time: clock(check.due_at) })}
    {check.checked_at !== null && <> · {t("Checked {time}", { time: clock(check.checked_at) })}</>}
    {late && <div>{t("Measurement received after the check.")}</div>}
    {outcome.status === "missing" && <div>{t("No matching measurement yet. Late data will update this experiment.")}</div>}
  </div>
}

const ExperimentCard = ({ row: r, now }: { row: Experiment; now: number }) => {
  const open = useOpenTicket()
  const winner = r.proposals.find((p) => p.lane === r.decision)
  const warn = ["withdrawn", "stopped", "no_sample", "missing"].includes(r.outcome.status)
  return <Card pad style={{ minWidth: 0, overflowWrap: "anywhere" }}>
    <div {...ui.stack()}>
      <div {...ui.row()}>
        <span {...cn(ui.small(), ui.muted())}>#{r.id} · {t(r.baselineOnly ? "Baseline study" : r.kind === "growth" ? "Growth test" : "Process improvement")}</span>
        <Pill tone={warn ? "warn" : r.outcome.status === "observed" ? "ok" : "kernel"}>{t(r.decision === "neither" ? "Both declined" : states[r.outcome.status] ?? r.outcome.status)}</Pill>
        <span {...cn(ui.small(), ui.muted())} style={{ marginLeft: "auto" }}>{t("{t} ago", { t: ago(now - r.started_at) })}</span>
      </div>
      <div>
        <h3 {...ui.h3()}>{winner ? tx(winner.title) : scopeLabel(r)}</h3>
        {winner && <div {...cn(ui.small(), ui.muted())}>{scopeLabel(r)}</div>}
      </div>
      <Result {...r} />
      <FollowUp {...r} />
      {r.reason && <div title={r.reason}>{t(tx(r.reason))}</div>}
      <div {...ui.row()}>
        {r.ticket_id && <Button sm onClick={() => open(r.ticket_id!)}>{r.ticket_id} · {t(STATE_LABEL[r.ticket_state ?? ""] ?? "")}</Button>}
        <span {...cn(ui.small(), ui.muted())}>{t("Analysis {used} of {cap}", { used: usd(r.cost), cap: usd(r.budget) })}</span>
      </div>
      <details>
        <summary style={{ cursor: "pointer" }}>{t("Compare proposals and evidence")}</summary>
        <div {...ui.stack()} style={{ marginTop: 12 }}>
          <div {...ui.row()}>{r.lanes.map((l) => <Pill key={l.lane} mono>{l.lane === "review" ? t("Independent review") : l.lane} · {t(l.status)} · {usd(l.cost)}</Pill>)}</div>
          {r.proposals.map((p) => <div key={p.lane}>
            <h3 {...ui.h3()}>{p.lane} · {tx(p.title)} {p.lane === r.decision && <Pill tone="signal">{t("Selected")}</Pill>}</h3>
            <Kv rows={[
              [t("Hypothesis"), tx(p.hypothesis)], [t("Intervention"), tx(p.intervention)], [t("Validation"), tx(p.test)],
              [t("Measurement"), p.follow_up_hours === null ? tx(p.measure) : `${tx(p.measure)} · ${t("Check {hours}h after delivery", { hours: p.follow_up_hours })}`],
              [t("Stop rule"), tx(p.stop)], [t("Evidence IDs"), p.evidence.join(", ")],
              [t("Scope"), p.target],
            ]} />
          </div>)}
        </div>
      </details>
    </div>
  </Card>
}

export const Experiments = ({ swarms, now }: Pick<Snapshot, "swarms" | "now">) => {
  if (!swarms.length) return null
  const cards = (rows: Snapshot["swarms"]) => <div {...ui.grid2()}>{rows.map((r) => <ExperimentCard key={r.id} row={r} now={now} />)}</div>
  return <section {...ui.stack()} style={{ marginBottom: 24 }}>
    <div>
      <h2 {...ui.h2()}>{t("Swarm experiments")}</h2>
      <p {...ui.lead()}>{t("Two proposals, one independent review. Follow-up measurements alone cannot establish cause.")}</p>
    </div>
    {cards(swarms.slice(0, 2))}
    {swarms.length > 2 && <details><summary style={{ cursor: "pointer", marginBottom: 12 }}>{t("Earlier investigations ({count})", { count: swarms.length - 2 })}</summary>{cards(swarms.slice(2))}</details>}
  </section>
}

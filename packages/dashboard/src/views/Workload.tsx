import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { api, type Snapshot } from "../api.ts"
import { locale, usd } from "../format.ts"
import { t } from "../i18n.ts"
import { useOpenTicket } from "../nav.ts"
import { Button, Card, cn, Head, Meter, ui } from "../ui.tsx"

/** Fetch closed days only while Quality is visible. A company midnight or
 * project change invalidates this comparison without polling the ledger. */
export const Workload = ({ state }: { state: Snapshot }) => {
  const [selected, setSelected] = useState("")
  const open = useOpenTicket()
  const day = new Date(state.now).toLocaleDateString("en-CA", { timeZone: state.company.timezone })
  const q = useQuery({ queryKey: ["baseline", day, state.settings.revision], queryFn: api.baseline })
  if (q.isError) return <p role="alert">{t("Could not load the weekly comparison.")}</p>
  if (!q.data) return <p {...ui.muted()}>{t("Loading…")}</p>
  const { weeks, timezone } = q.data
  const date = new Intl.DateTimeFormat(locale(), { timeZone: timezone, month: "short", day: "numeric" })
  const projects = weeks[0]?.projects ?? []
  const project = projects.some((p) => p.project === selected) ? selected : ""
  const last = weeks.at(-1)?.company
  return <section style={{ marginBottom: 24 }}>
    <Head title={t("Operator workload")} lead={t("Last 14 complete days · {tz}. Counts exclude diagnostics.", { tz: timezone })}
      right={<select {...cn(ui.input(), ui.select())} aria-label={t("Project")} value={project} onChange={(e) => setSelected(e.target.value)}>
        <option value="">{t("All registered projects")}</option>
        {projects.map((p) => <option key={p.project}>{p.project}</option>)}
      </select>} />
    <div {...ui.grid2()}>
      {[...weeks].reverse().map((w, index) => {
        const p = w.projects.find((r) => r.project === project) ?? w.project_totals
        return <Card key={w.from} pad>
          <div {...ui.stack()}>
            <div {...ui.row()} style={{ justifyContent: "space-between" }}>
              <h3 {...ui.h3()}>{t(index === 0 ? "Last 7 days" : "Previous 7 days")} · {date.formatRange(Date.parse(w.from), Date.parse(w.until) - 1)}</h3>
              <span {...cn(ui.small(), ui.muted())}>{t("{n} declined", { n: p.declined })}</span>
            </div>
            <div>
              <div {...ui.row()} style={{ marginBottom: 6 }}>
                <strong {...ui.big()}>{p.autonomous_rate === null ? "—" : Math.round(p.autonomous_rate * 100) + "%"}</strong>
                <span>{p.completed ? t("{n} of {total} completed without intervention", { n: p.autonomous, total: p.completed }) : t("No completed tickets")}</span>
              </div>
              <Meter plain ratio={p.autonomous_rate ?? 0} />
              <div {...cn(ui.small(), ui.muted())} style={{ marginTop: 6 }}>{t("{a} approval only · {b} with other assistance", { a: p.approval_only, b: p.assisted })}</div>
            </div>
            <dl style={{ margin: 0, display: "grid", gap: 6 }}>
              {[
                [t("Tickets with a successful session"), p.session_tickets],
                [t("Approval / manual / other requests"), `${p.approvals} / ${p.manual} / ${p.other}`],
                [t("Extra requests per completion"), p.extra_per_completion?.toFixed(2) ?? "—"],
                [t(state.budget.mode === "advisory" ? "API equivalent per completion" : "Model cost per completion"), p.usd_per_completion === null ? "—" : usd(p.usd_per_completion)],
                [t("Matching grades"), p.labels ? `${p.agreements} / ${p.labels}` : "—"],
                [t("Tickets with follow-up data"), p.outcomes.length],
              ].map(([name, value]) => <div key={name} {...ui.row()} style={{ justifyContent: "space-between", gap: 4 }}>
                <dt {...ui.muted()}>{name}</dt><dd {...ui.num()} style={{ margin: 0 }}>{value}</dd>
              </div>)}
            </dl>
            {!!p.disagreements.length && <div {...ui.row()}>
              <span {...ui.small()}>{t("Review disagreements")}</span>
              {p.disagreements.map((id) => <Button key={id} sm onClick={() => open(id)}>{id}</Button>)}
            </div>}
          </div>
        </Card>
      })}
    </div>
    <div {...cn(ui.small(), ui.muted())} style={{ marginTop: 10, lineHeight: 1.65 }}>
      {last && !project && <p>{t("Company inbox over the last 7 days, including work outside projects · {total} requests, {manual} manual", { total: last.inbox, manual: last.manual })}</p>}
      <p>{t("Intervention includes inbox requests, Operator notes and state changes after opening. Extra requests exclude approvals.")}</p>
    </div>
  </section>
}

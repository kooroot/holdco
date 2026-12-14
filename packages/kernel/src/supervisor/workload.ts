/** Work and Operator attention in [from, until). This report also runs against
 * an unopened company snapshot. Never initialize a Store or consult live state. */
import type { Database } from "bun:sqlite"

const median = (values: number[]) => {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2
}

/** Count requests when opened, even on work that is later declined. Timing is
 * elapsed time to a decision, not minutes worked by the Operator. */
export const inboxLoad = (db: Database, from: number, until: number, project: string | null = null) => {
  const rows = db.query<{ id: number; kind: string; created_at: number; decided_at: number | null; status: string }, [string | null, string | null, number, number]>(`
    SELECT i.id,i.kind,i.created_at,i.decided_at,i.status FROM inbox i LEFT JOIN tickets t ON t.id=i.ticket_id
    WHERE (? IS NULL OR t.project=?) AND t.opened_by IS NOT 'smoke' AND i.created_at>=? AND i.created_at<? ORDER BY i.id
  `).all(project, project, from, until)
  const closed = rows.filter((i) => i.decided_at !== null && i.decided_at < until)
  const times = closed.filter((i) => i.status === "approved" || i.status === "rejected").map((i) => i.decided_at! - i.created_at)
  const approvals = rows.filter((i) => i.kind === "t3").length
  const manual = rows.filter((i) => i.kind === "manual_action").length
  return {
    inbox: rows.length, approvals, manual, other: rows.length - approvals - manual,
    decided: times.length, median_ms: median(times), expired: closed.filter((i) => i.status === "expired").length,
    open_at_close: rows.length - closed.length, recoveries: rows.filter((i) => i.kind === "recovery").map((i) => i.id),
  }
}

/** The delivery cohort is different from the week's queue. Follow each ticket
 * from opening through completion, including requests raised in a previous week.
 * A rollback before close removes the delivery. A later one belongs to its own week. */
export const workload = (db: Database, project: string, from: number, until: number) => {
  const ends = db.query<{ state: string; approval: number; assisted: number }, [string, number, number, number]>(`
    SELECT e.to_state AS state,
      EXISTS (SELECT 1 FROM inbox i WHERE i.ticket_id=t.id AND i.created_at<=e.at AND i.kind='t3') AS approval,
      (EXISTS (SELECT 1 FROM inbox i WHERE i.ticket_id=t.id AND i.created_at<=e.at AND i.kind<>'t3')
       OR EXISTS (SELECT 1 FROM ticket_comments c WHERE c.ticket_id=t.id AND c.author='operator' AND c.at<=e.at)
       OR EXISTS (SELECT 1 FROM ticket_events h WHERE h.ticket_id=t.id AND h.actor='operator' AND h.from_state IS NOT NULL AND h.id<=e.id)) AS assisted
    FROM ticket_events e JOIN tickets t ON t.id=e.ticket_id
    WHERE t.project=? AND t.opened_by<>'smoke' AND e.at>=? AND e.at<? AND e.to_state IN ('done','declined')
      AND e.id=(SELECT h.id FROM ticket_events h WHERE h.ticket_id=t.id AND h.at<? ORDER BY h.id DESC LIMIT 1)
  `).all(project, from, until, until)
  const done = ends.filter((e) => e.state === "done")
  const completed = done.length
  const autonomous = done.filter((e) => !e.approval && !e.assisted).length
  const approval_only = done.filter((e) => e.approval && !e.assisted).length
  const load = inboxLoad(db, from, until, project)
  const sessions = db.query<{ sessions: number; session_tickets: number }, [string, number, number]>(`
    SELECT COUNT(*) AS sessions, COUNT(DISTINCT s.ticket_id) AS session_tickets FROM sessions s JOIN tickets t ON t.id=s.ticket_id
    WHERE t.project=? AND t.opened_by<>'smoke' AND s.ended_at>=? AND s.ended_at<?
      AND s.status='success' AND s.engine_session_id IS NOT NULL AND s.id NOT GLOB 'rp-*'
  `).get(project, from, until)!
  // The ledger includes failed attempts and project-funded investigations without a production ticket.
  const { model_usd } = db.query<{ model_usd: number }, [string, number, number]>(`
    SELECT COALESCE(SUM(l.usd),0) AS model_usd FROM ledger l
    LEFT JOIN sessions s ON s.id=l.session_id LEFT JOIN tickets t ON t.id=s.ticket_id
    WHERE l.project=? AND l.at>=? AND l.at<? AND t.opened_by IS NOT 'smoke'
  `).get(project, from, until)!
  const counts = {
    ...sessions, completed, declined: ends.length - completed,
    autonomous, approval_only, assisted: completed - autonomous - approval_only, ...load, model_usd,
  }
  return { ...counts, ...rates(counts) }
}

/** Divide pooled counts, never average project percentages or mix company-wide
 * requests with project deliveries. Missing output leaves the rate unknown. */
export const rates = (counts: { completed: number; autonomous: number; inbox: number; approvals: number; model_usd: number }) => {
  const perCompletion = (n: number) => counts.completed ? n / counts.completed : null
  return {
    autonomous_rate: perCompletion(counts.autonomous), requests_per_completion: perCompletion(counts.inbox),
    extra_per_completion: perCompletion(counts.inbox - counts.approvals), usd_per_completion: perCompletion(counts.model_usd),
  }
}

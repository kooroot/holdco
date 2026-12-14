/** Execution policy reads evidence and prices. Only the caller changes a ticket or starts an effect. */
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import type { CompanyConfig } from "../config/company.ts"
import { checkEnvelope, envelopeFor, envelopeStart, monthStart, reservation } from "../policy/envelopes.ts"
import { tierForChange, UnknownAction } from "../policy/tiers.ts"
import type { Verdict } from "../protocol/verdict.ts"
import type { Store, Ticket } from "../store/store.ts"
import { changedPaths, defaultBranch, headOf } from "./worktrees.ts"
import { hasRestoredFixture, RECOVERY_CHECK } from "./rehearsal.ts"
import { executablePlan } from "./artifacts.ts"

const KERNEL_GATES = new Set(["verification-approved", "replay-gain", "canary-clean"])
export const verificationGates = (gates: ReadonlyArray<string>) => gates.filter((g) => !KERNEL_GATES.has(g))

export const executorVersion = (config: CompanyConfig, t: Ticket, root: string, env: Record<string, string | undefined>) => {
  const executor = t.action ? config.executors?.[t.action] : undefined
  if (!executor) return undefined
  const project = config.projects.find((p) => p.id === t.project)
  return executablePlan(executor, executor.cwd === "company" ? root : resolve(root, project?.path ?? "."), env).version
}

export const changeRisk = (config: CompanyConfig, store: Store, t: Ticket, root: string, tag: string, now: number) => {
  if (!t.action) throw new UnknownAction("")
  const project = config.projects.find((p) => p.id === t.project)
  const repo = resolve(root, project?.path ?? ".")
  const base = t.department === "improvement" ? tag : defaultBranch(repo)
  const paths = t.branch ? changedPaths(repo, base, t.branch) : []
  const risk = tierForChange(config, t.action, project ? { repo: "project", projectId: project.id } : { repo: "company" }, paths, store.demotions(t.action))
  const action = config.actions.find((a) => a.id === t.action)
  const envelope = action && envelopeFor(config, action)
  if (!action || !envelope) return { project, repo, paths, ...risk }
  const month = monthStart(config, now)
  const rows = store.envelopeUsage(Math.min(month, envelopeStart(envelope, now, month)), now)
  const { exceeded, board } = checkEnvelope(config, action, envelope, rows, now, month)
  if (!board && !exceeded) return { project, repo, paths, ...risk }
  const tier: "T2" | "T3" = board || risk.tier === "T3" || config.modules.executive !== "ceo+coo" ? "T3" : "T2"
  const forcedBy = [...risk.forcedBy, board ?? `envelope ${envelope.id} exceeded`]
  return { project, repo, paths, tier, forcedBy, pause: exceeded && envelope.on_exceed === "pause_department" ? envelope.id : undefined }
}

export const judgmentRefusal = (config: CompanyConfig, store: Store, t: Ticket, repo: string, version: string | undefined) => {
  const row = store.verdictFor(t.id)
  const stale = (note: string) => ({ next: "ready_for_verification" as const, note })
  if (row?.verdict !== "approve") return stale("no approval bound to this work: judging again")
  const mismatch = store.judgmentMismatch(t, row)
  if (mismatch) return stale(mismatch)
  const head = t.branch ? headOf(repo, t.branch) : ""
  if (row.commit_sha !== head || (t.branch && !head)) return stale(`the branch moved after the verdict (${row.commit_sha?.slice(0, 8)} → ${head.slice(0, 8)}): judging the new head`)
  if (version !== store.subject(t.id)?.executor_version) return stale("executor artifact or command changed after verification")
  const action = config.actions.find((a) => a.id === t.action)
  if (!action) throw new UnknownAction(t.action ?? "")
  const executor = config.executors?.[action.id]
  const verdict = JSON.parse(row.payload) as Verdict
  const missing = verificationGates(action.gates).filter((g) =>
    (g === "rollback-tested" && executor && !executor.undo) ||
    (g === RECOVERY_CHECK && !hasRestoredFixture(store.checkRuns(t.id),
      config.projects.find((p) => p.id === t.project)?.checks?.[RECOVERY_CHECK], row)) ||
    !verdict.gates?.some((x) => x.gate === g && x.passed && x.evidence.trim().length > 0))
  if (!missing.length) return
  const note = `gate(s) not evidenced by Verification: ${missing.join(", ")}`
  return t.state === "awaiting_approval" ? stale(note) : { next: "rejected" as const, note }
}

/** D102/D105: an approval is for the submitted effect. Keep command arguments out of metadata.
 * A pause, a schedule edit or a new budget period does not change the approved target. */
export const approvalKey = (config: CompanyConfig, ticket: Ticket, version: string | undefined) => {
  const project = config.projects.find((p) => p.id === ticket.project)
  const action = ticket.action
  const terms = [
    action, ticket.project, ticket.branch, project?.path, project?.merge, version,
    action && reservation(config, action),
  ]
  return createHash("sha256").update(JSON.stringify(terms)).digest("hex")
}

/** Evaluate the current wait only. No file, ticket, approval or action is written here. */
export const approvalPlan = (config: CompanyConfig, store: Store, t: Ticket, root: string, tag: string, now: number, env: Record<string, string | undefined>) => {
  if (t.approval_stage !== "inbox") return
  const proposal = store.proposal(t.id)
  if (proposal?.canary) return { kind: "canary" } as const
  if (store.inboxOpen().some((i) => i.ticket_id === t.id)) return

  const since = store.db.query<{ at: number | null }, [string]>("SELECT MAX(at) AS at FROM ticket_events WHERE ticket_id = ? AND to_state = 'awaiting_approval'").get(t.id)?.at ?? 0
  const decision = store.db.query<{ kind: string; status: string }, [string, number]>(`
    SELECT kind, status FROM inbox WHERE ticket_id = ? AND kind IN ('manual_action','t3','t2_objection','coo_timeout')
      AND created_at >= ? ORDER BY id DESC LIMIT 1
  `).get(t.id, since)
  const manual = decision?.kind === "manual_action"
  if (manual && decision.status === "approved") return { kind: "performed" } as const
  if (decision?.status === "rejected" || decision?.status === "expired") {
    return { kind: "declined", note: `${manual ? "manual action" : "inbox"} ${decision.status}` } as const
  }

  const version = executorVersion(config, t, root, env)
  if (!t.action || store.getMeta(`approval:${t.id}`) !== approvalKey(config, t, version)) return { kind: "reverify" } as const
  const stored = store.getMeta(`tier:${t.id}`)
  const tier = stored === "T2" && changeRisk(config, store, t, root, tag, now).tier !== "T3" ? "T2" : "T3"
  const review = (proposal?.review as { decision?: string } | undefined)?.decision
  if (decision?.status === "approved" || (tier === "T2" && review === "concur")) return { kind: "execute", tier, version } as const
  if (review === "concur" || config.modules.executive !== "ceo+coo") return { kind: "ask", tier, proposal, review } as const
}

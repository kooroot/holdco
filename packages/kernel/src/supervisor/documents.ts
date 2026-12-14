/** Internal deliverables end on the reviewed branch. Nothing here publishes, merges or calls a vendor. */
import { spawnSync } from "node:child_process"
import type { CompanyConfig } from "../config/company.ts"
import type { Store, Ticket } from "../store/store.ts"

const owners = new Map([
  ["research.report", "research"], ["content.draft", "gtm"], ["ops.observe", "operations"],
])

export const documentPath = (config: CompanyConfig, t: Ticket) => {
  if (!t.action || !t.project || owners.get(t.action) !== t.department || config.executors?.[t.action]) return
  if (!config.projects.some((p) => p.id === t.project)) return
  const action = config.actions.find((a) => a.id === t.action)
  if (!action || action.department !== t.department || action.envelope || action.max_cost_usd !== undefined) return
  return `docs/holdco/${t.department}/${t.id}.md`
}

interface Document { path: string; body: string; commit: string; blob: string; branch: string }

/** Read by object ID, never from a checkout or a path copied from an agent's note. */
export const readDocument = (store: Store, t: Ticket, repo: string, path: string): Document | undefined => {
  const subject = store.subject(t.id)
  const commit = subject?.commit_sha
  if (!commit || !subject.base_sha || t.branch !== `t/${t.id}`) return
  const changed = spawnSync("git", ["diff", "--quiet", `${subject.base_sha}...${commit}`, "--", path], { cwd: repo })
  if (changed.status !== 1) return
  const tree = spawnSync("git", ["ls-tree", commit, "--", path], { cwd: repo, encoding: "utf8" })
  const blob = /^100644 blob ([0-9a-f]+)\t/.exec(tree.stdout)?.[1]
  if (tree.status !== 0 || !blob) return
  const file = spawnSync("git", ["cat-file", "blob", blob], { cwd: repo, maxBuffer: 1024 * 1024 })
  if (file.status !== 0 || file.error || file.stdout.includes(0)) return
  let body: string
  try { body = new TextDecoder("utf-8", { fatal: true }).decode(file.stdout) } catch { return }
  if (!body.trim()) return
  return { path, body, commit, blob, branch: t.branch }
}

export const deliveredDocument = (store: Store, ticket: string): Document | null => {
  const row = store.db.query<{ outputs: string }, [string]>(`
    SELECT outputs FROM action_log WHERE ticket_id=? AND status='done' AND rolled_back=0
      AND json_extract(undo,'$.kind')='withdraw-document' ORDER BY id DESC LIMIT 1
  `).get(ticket)
  return row ? JSON.parse(row.outputs) : null
}

export const documentIndex = (store: Store) => store.db.query<{ ticket_id: string; path: string; at: number }, []>(`
  SELECT ticket_id, json_extract(outputs,'$.path') AS path, at FROM action_log
  WHERE status='done' AND rolled_back=0 AND json_extract(undo,'$.kind')='withdraw-document'
  ORDER BY id DESC
`).all()

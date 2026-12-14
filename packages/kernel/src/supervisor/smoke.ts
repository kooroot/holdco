/** An installation probe has one deliverable. It never becomes ordinary work or audit evidence. */
import { spawnSync } from "node:child_process"
import { END_STATES, type Store, type Ticket, TRANSITIONS } from "../store/store.ts"
import { changedPaths, defaultBranch } from "./worktrees.ts"

const FILE = "docs/holdco/engineering/smoke.md"

export const openSmoke = (store: Store, project: string, now: number) =>
  store.createTicket({
    department: "engineering", project, state: "triaged", action: "code.branch", opened_by: "smoke", now,
    title: "Smoke test: one file on a branch",
    goal: `Create ${FILE} containing exactly the line "holdco smoke ok" and commit it on the ticket branch. Work alone. Nothing else.`,
    why: "The Operator is checking that sessions, tools, Verification and the kernel work together on this machine.",
    done_criteria: [`${FILE} exists on the branch`, "its content is the single line: holdco smoke ok", "no other file changed"],
  })

export const checkSmokeBranch = (t: Ticket, repo: string, branch: string) => {
  if (t.action !== "code.branch" || t.branch !== branch) throw new Error("smoke requires code.branch on its own ticket branch")
  const paths = changedPaths(repo, defaultBranch(repo), t.branch)
  if (paths.length !== 1 || paths[0] !== FILE) throw new Error(`smoke must change only ${FILE}`)
  const result = spawnSync("git", ["show", `${t.branch}:${FILE}`], { cwd: repo, encoding: "utf8" })
  if (result.status !== 0 || !/^holdco smoke ok(?:\r?\n)?$/.test(result.stdout)) throw new Error(`unexpected content in ${FILE}`)
}

/** Interrupted probes must not wake up when the service next starts. */
export const closeSmoke = (store: Store, id: string, reason: string, now: number) =>
  store.transaction(() => {
    const t = store.ticket(id)
    if (!t || t.opened_by !== "smoke" || END_STATES.has(t.state)) return
    if (!TRANSITIONS[t.state].includes("declined")) store.transition(id, "blocked", "kernel", reason, now)
    store.transition(id, "declined", "kernel", reason, now)
    for (const item of store.inboxOpen()) if (item.ticket_id === id) store.inboxDecide(item.id, "expired", reason, now)
  })

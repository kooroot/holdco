/**
 * The scripted model: what a well-behaved agent of each role does, one step per model request.
 *
 * It keeps no state. Every request carries the whole conversation, so the next step follows from the prompt and from
 * how many steps have already come back — the same way for a session that was cut and started again. The work itself
 * is done by the real client: the shell commands run in its sandbox, the company tools go through its MCP connection
 * to the kernel, and the guard hook sees every call.
 */
import type { Brain, Move, Step, Turn } from "./provider.ts"

export type RoleKind = "ceo" | "coo" | "improvement" | "senior" | "verification" | "junior" | "digest" | "other"

const last = (re: RegExp, text: string): RegExpExecArray | undefined => {
  let found: RegExpExecArray | undefined
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`)
  for (let m = g.exec(text); m !== null; m = g.exec(text)) found = m
  return found
}

/** Which session this is, from the first line of the kernel's prompt (supervisor.ts writes them). */
export const roleOf = (prompt: string): { readonly kind: RoleKind; readonly ticket?: string } => {
  const verify = last(/^# Verify ticket (\S+): /m, prompt)
  if (verify) return { kind: "verification", ticket: verify[1] as string }
  const brief = last(/^# Brief (\S+) for ticket (\S+)$/m, prompt)
  if (brief) return { kind: "junior", ticket: brief[2] as string }
  const ticket = last(/^# Ticket (\S+): /m, prompt)
  if (ticket) return { kind: "senior", ticket: ticket[1] as string }
  if (/^# CEO cycle at /m.test(prompt)) return { kind: "ceo" }
  if (/^# COO review at /m.test(prompt)) return { kind: "coo" }
  if (/^# Improvement cycle at /m.test(prompt)) return { kind: "improvement" }
  if (/^Write the narrative section for this week's digest/m.test(prompt)) return { kind: "digest" }
  return { kind: "other" }
}

const parse = <T>(text: string, fallback: T): T => {
  try { return JSON.parse(text) as T } catch { return fallback }
}

/** A step the script took failed: say so and stop, without a report. The kernel treats that as a failed session. */
export const GAVE_UP = "scripted step failed"
const gaveUp = (steps: ReadonlyArray<Step>): Move | undefined => {
  const bad = steps.find((s) => s.failed)
  return bad ? { kind: "final", text: `${GAVE_UP} (${bad.kind} ${bad.name}): ${bad.text.slice(0, 400)}` } : undefined
}

/** The file a ticket asks for: its done criteria name it as "<path> exists". */
export const wantedFile = (prompt: string, ticket: string): string => last(/^- (\S+) exists\b/m, prompt)?.[1] ?? `work/${ticket}.txt`

/** New tickets are triaged, verified ones waiting for a proposal get one: [list new, triage…, list waiting, propose…]. */
const ceo = (t: Turn): Move => {
  const done = t.steps.length
  if (done === 0) return { kind: "tool", name: "ticket_list", args: { states: ["new"] } }
  const fresh = parse<Array<{ id: string }>>(t.steps[0]?.text ?? "", [])
  const next = fresh[done - 1]
  if (next) return { kind: "tool", name: "ticket_triage", args: { triage: { ticket: next.id, decision: "triage", department: "engineering", action: "code.merge.app", priority: 2, note: "fits the strategy" } } }
  if (done === fresh.length + 1) return { kind: "tool", name: "ticket_list", args: { states: ["awaiting_approval"] } }
  const waiting = parse<Array<{ id: string; goal: string; why: string; approval_stage: string | null }>>(t.steps[fresh.length + 1]?.text ?? "", []).filter((w) => w.approval_stage === "needs_proposal")
  const w = waiting[done - fresh.length - 2]
  if (w) return { kind: "tool", name: "proposal_submit", args: { proposal: { ticket: w.id, title: `Merge ${w.id}`, decision: `Merge the verified branch for ${w.id} into main`, goal: w.goal, alternatives_rejected: ["leave it unmerged"], expected_cost: "$0", rollback_plan: "holdco rollback reverts the merge commit", why_now: w.why, risk: "low; verified", reversibility: "revert within the window", evidence: ["verdict approve"] } } }
  return { kind: "final", report: { triage: [], proposals: [], opened_tickets: [], narrative: "steady" } }
}

const senior = (t: Turn, ticket: string): Move => {
  const branch = last(/ on branch (\S+); commit there/, t.prompt)?.[1] ?? `t/${ticket}`
  const action = last(/^Registry action the result needs: (\S+)$/m, t.prompt)?.[1] ?? "code.merge.app"
  const file = wantedFile(t.prompt, ticket)
  switch (t.steps.length) {
    case 0: return { kind: "sh", command: "git status --short && git log --oneline -3" }
    case 1: return { kind: "sh", command: `mkdir -p "$(dirname ${file})" && printf '%s\\n' 'made for ${ticket}' > ${file} && git add -- ${file} && (git diff --cached --quiet || git commit -qm '${ticket}: add ${file}') && git log --oneline -1` }
    case 2: return { kind: "tool", name: "ticket_update", args: { state: "ready_for_verification", note: `${file} is on the branch`, branch, action } }
    default: return { kind: "final", report: { ticket, status: "ready", summary: `added ${file}`, branch, action, changed_paths: [file], assumptions: [], opened_tickets: [] } }
  }
}

const verification = (t: Turn, ticket: string): Move => {
  const rubric = last(/ Rubric: (\S+?)\. /, t.prompt)?.[1] ?? "engineering.md#app"
  const gates = (last(/Mechanical gates required by this action: ([^\n]*?)\.$/m, t.prompt)?.[1] ?? "").split(",").map((g) => g.trim()).filter((g) => g !== "" && g !== "none")
  const file = wantedFile(t.prompt, ticket)
  const verdict = {
    ticket, rubric, verdict: "approve", scores: { correctness: 4, scope: 4, tests: 3 }, overall: 3.7, confidence: "high", failures: [],
    gates: gates.map((gate) => ({ gate, passed: true, evidence: `${file} is on the branch; the kernel's own checks ran` })),
    summary: `${file} is present and says what the ticket asked`,
  }
  switch (t.steps.length) {
    case 0: return { kind: "sh", command: `cat ${file} && git log --oneline -2` }
    case 1: return { kind: "tool", name: "verdict_submit", args: { verdict } }
    default: return { kind: "final", report: verdict }
  }
}

const junior = (t: Turn): Move => {
  const brief = last(/"brief_id": "([^"]+)"/, t.prompt)?.[1] ?? "?"
  const file = last(/"location": "([^"]+)"/, t.prompt)?.[1] ?? `work/${brief}.txt`
  if (t.steps.length === 0) return { kind: "sh", command: `mkdir -p "$(dirname ${file})" && printf '%s\\n' 'made for ${brief}' > ${file} && git add -- ${file} && (git diff --cached --quiet || git commit -qm '${brief}: add ${file}') && git log --oneline -1` }
  return { kind: "final", report: { brief_id: brief, status: "done", result: `${file} committed`, criteria: [{ item: `${file} exists on the branch`, state: "met", evidence: "git log" }], evidence: ["commit"], assumptions: [], deviations: [], open_questions: [], cost: { turns: 2, spend_usd: 0.01 } } }
}

/**
 * A command the client's sandbox could not even start (`bwrap: Can't find source path …` — measured on Claude Code
 * 2.1.337 when two sessions overlap: one session's sandbox lists a file another process is just removing). It says
 * nothing about the command. A model reads the error and runs the command again; so does the script, a few times.
 */
const SANDBOX_START = /\bbwrap: |\bsandbox-exec: /
export const couldNotStart = (s: Step): boolean => s.failed && s.kind === "sh" && SANDBOX_START.test(s.text)
const RETRIES = 3

export const brain: Brain = (turn) => {
  const role = roleOf(turn.prompt)
  const flakes = turn.steps.filter(couldNotStart).length
  const t: Turn = flakes > 0 && flakes <= RETRIES ? { ...turn, steps: turn.steps.filter((s) => !couldNotStart(s)) } : turn
  const stop = gaveUp(t.steps)
  if (stop) return stop
  switch (role.kind) {
    case "ceo": return ceo(t)
    case "senior": return senior(t, role.ticket as string)
    case "verification": return verification(t, role.ticket as string)
    case "junior": return junior(t)
    case "improvement": return { kind: "final", report: { ticket: "IMPROVEMENT-CYCLE", status: "nothing_to_do", summary: "no recurring cause", changed_paths: [], assumptions: [], opened_tickets: [] } }
    case "coo": return { kind: "final", text: "nothing to review" }
    case "digest": return { kind: "final", text: "A quiet week." }
    case "other": return { kind: "final", text: "ok" }
  }
}

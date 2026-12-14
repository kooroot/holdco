// Dev fixture: a company with a week of activity, served by the dashboard API. `bun scripts/seed.ts` then `bun run dev`.
// Seed a richer company for screenshots, start the dashboard, print the URL.
import { appendSessionEvent } from "../../kernel/src/supervisor/journal.ts"
import type { SessionEvent } from "../../kernel/src/engine/types.ts"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import * as NodePath from "node:path"
import { Schema } from "effect"
import { CompanyConfig } from "../../kernel/src/config/company.ts"
import { renderCompanyYaml, scaffold } from "../../kernel/src/scaffold/scaffold.ts"
import { statementHash, Store } from "../../kernel/src/store/store.ts"
import { startDashboard } from "../../kernel/src/dashboard/server.ts"
import { startAsk } from "../../kernel/src/supervisor/ask.ts"
import type { Engine } from "../../kernel/src/engine/types.ts"
const parent = process.env["SEED_DIR"] ?? process.env["TMPDIR"] ?? "/tmp"
mkdirSync(parent, { recursive: true })
const base = mkdtempSync(NodePath.join(parent, "holdco-seed-"))
process.on("exit", () => rmSync(base, { recursive: true, force: true }))
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0))
const git = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" }).stdout.trim()
const app = NodePath.join(base, "acme"); mkdirSync(app)
git(app, "init", "-q", "-b", "main"); git(app, "config", "user.email", "t@t"); git(app, "config", "user.name", "t")
mkdirSync(NodePath.join(app, "packages/seller/src"), { recursive: true })
writeFileSync(NodePath.join(app, "README.md"), "# acme\n"); writeFileSync(NodePath.join(app, "packages/seller/src/index.ts"), "export const price = (n: number) => n * 100\nexport const fee = 0.02\n")
git(app, "add", "-A"); git(app, "commit", "-qm", "init")
git(app, "checkout", "-q", "-b", "t/ENG-3")
writeFileSync(NodePath.join(app, "packages/seller/src/index.ts"), "export const price = (n: number, currency = \"USD\") => ({ amount: n * 100, currency })\nexport const fee = 0.025 // settlement fee incl. network\nexport const settle = (amount: number) => amount * (1 - fee)\n")
writeFileSync(NodePath.join(app, "packages/seller/src/settle.test.ts"), "import { settle } from \"./index\"\ntest(\"settle takes the fee\", () => expect(settle(100)).toBe(97.5))\n")
git(app, "add", "-A"); git(app, "commit", "-qm", "settlement fee + currency"); git(app, "checkout", "-q", "main")
const dir = NodePath.join(base, "co")
scaffold({ dir, preset: "full", github: "operator", kernelVersion: "0.0.0", companyName: "acme", mission: "Ship acme: the product this seed pretends to run" })
const raw = Bun.YAML.parse(readFileSync(NodePath.join(dir, "company.yaml"), "utf8")) as any
raw.projects = [{ id: "acme", path: "../acme", class: "core", share: 0.7, locked: [], verify: ["bun", "test"], checks: { e2e: ["bun", "run", "e2e"] }, checker: ["scripts/check.sh"] }, { id: "arcade", path: "../arcade", class: "experiment", share: 0.3, locked: [], kill_criteria: "no players by March", paused: true }]
raw.budget.enforce = process.env["ENFORCE"] ?? "advisory" // the seed shows the subscription-login look by default (D81)
raw.budget.shares = { engineering: 0.3, research: 0.05, gtm: 0.05, operations: 0.05, verification: 0.2, executive: 0.25, improvement: 0.1 }
const config = Schema.decodeUnknownSync(CompanyConfig)(raw)
writeFileSync(NodePath.join(dir, "company.yaml"), renderCompanyYaml(config, "full"))
git(dir, "config", "user.email", "t@t"); git(dir, "config", "user.name", "t"); git(dir, "commit", "-qam", "seed")
const store = Store.open(dir)
const now = Date.now(); const H = 3600_000
// D72: subscription limits as the supervisor would have polled them
store.setMeta("quota:claude", JSON.stringify({ engine: "claude", plan: "max", fetched_at: Date.now() - 3 * 60_000, source: "endpoint", windows: [{ id: "5h", label: "5-hour", used_pct: 42, resets_at: Date.now() + 2 * H, length_ms: 5 * H }, { id: "7d", label: "7-day", used_pct: 61, resets_at: Date.now() + 2.5 * 24 * H, length_ms: 7 * 24 * H }] }))
store.setMeta("quota:codex", JSON.stringify({ engine: "codex", plan: "plus", fetched_at: Date.now() - 40_000, source: "session", windows: [{ id: "5h", label: "5-hour", used_pct: 93, resets_at: Date.now() + 50 * 60_000, length_ms: 5 * H }, { id: "7d", label: "weekly", used_pct: 30, resets_at: Date.now() + 5 * 24 * H, length_ms: 7 * 24 * H }] }))
const mk = (o: any) => store.createTicket({ opened_by: "ceo", why: "strategy objective 1", done_criteria: ["tests pass", "docs updated"], now: now - 30 * H, ...o })
const t1 = mk({ department: "engineering", title: "Settlement fee applied at checkout", goal: "Sellers see the net amount before confirming", project: "acme", state: "awaiting_approval", action: "code.merge.app", checks: ["e2e"] })
store.db.run("UPDATE tickets SET branch='t/ENG-3', approval_stage='inbox', updated_at=? WHERE id=?", [now - 2 * H, t1.id])
// D90: what the kernel ran for it, against which commit and which criteria
{
  const subject = { action: t1.action, project: t1.project, base_sha: git(app, "rev-parse", "main"), commit_sha: git(app, "rev-parse", "t/ENG-3"), statement: statementHash(t1) }
  store.setSubject(t1.id, subject)
  store.addCheckRun({ ticket_id: t1.id, session_id: "v1", at: now - 3 * H - 60_000, name: "verify", command: "bun test", passed: true, exit_code: 0, duration_ms: 8400, overlaid: [], tail: "12 pass", ran: true, sandbox: "bwrap", ...subject })
  store.addCheckRun({ ticket_id: t1.id, session_id: "v1", at: now - 3 * H - 30_000, name: "e2e", command: "bun run e2e", passed: true, exit_code: 0, duration_ms: 41200, overlaid: [], tail: "3 flows ok", ran: true, sandbox: "bwrap", ...subject })
}
store.addVerdict({ ticket_id: t1.id, session_id: "v1", at: now - 3 * H, verdict: "approve", overall: 3.6, confidence: "high", payload: { summary: "Fee and currency are applied consistently; the new test covers settle(). Docs updated.", failures: [], gates: [{ gate: "ci-green", passed: true, evidence: "bun test: 12 pass" }] } })
store.setProposal(t1.id, { ticket: t1.id, title: "Merge settlement fee", decision: "Merge t/ENG-3 into main", goal: "net amount at checkout", alternatives_rejected: ["leave fee implicit"], expected_cost: "$0 (merge)", rollback_plan: "holdco rollback reverts the merge commit", why_now: "blocks the seller onboarding objective", risk: "low; verified, 1 file + test", reversibility: "24h challenge window", evidence: ["verdict approve 3.6/4"] }, false, now - 2 * H)
store.setReview(t1.id, { ticket: t1.id, decision: "concur", violates_policy: false, within_budget_and_capacity: true, rollback_executable: true, reasoning: "Policy allows it, the budget has room, the revert is one command." })
store.inboxAdd("t3", t1.id, { title: "Merge settlement fee into acme main", tier: "T3", recommendation: "CEO proposes, COO concurs", why_now: "blocks the seller onboarding objective", default: "reject after 72h" }, now - 2 * H)
// the blocked ticket carries text of the length and shape agents really write: several sentences, paths in backticks, a note in paragraphs
const t2 = mk({ department: "research", title: "Compare x402 vs ERC-7715 for delegated payments", project: "acme", state: "blocked", action: "research.report", now: now - 20 * H,
  goal: "Decide which delegated-payment standard acme's checkout builds on. Compare x402 and ERC-7715 against what the seller onboarding objective needs: a buyer approves a spending limit once, and later charges within that limit go through without another wallet prompt. The deliverable is `docs/holdco/research/RES-1.md`: a recommendation, a decision table, and the two integration paths sketched far enough that Engineering can estimate them.",
  why: "Strategy objective 1 (seller onboarding by the end of the quarter) depends on recurring charges. `ENG-7` and `ENG-9` cannot be scoped until the standard is chosen, and choosing wrong means rewriting the payment adapter after launch.",
  done_criteria: [
    "The report recommends exactly one standard for the first launch and says what would change that recommendation.",
    "A decision table compares both on wallet support today, gas cost per charge on the launch chain, revocation, and audit status, each cell with a source link.",
    "Each integration path lists the contracts and SDK calls involved and the files in `src/payments/` it would touch.",
    "Open questions that only the Operator can answer are listed separately, with the options and what each one implies.",
  ] })
store.db.run("UPDATE tickets SET note=?, updated_at=? WHERE id=?", ["Both standards fit the requirement, and which one is better depends on a decision that is not mine to make: which chain acme launches on first.\n\n(a) Base first: x402 has production wallets there today and the lowest cost per charge (about $0.002). ERC-7715 support on Base is announced but not shipped.\n(b) Ethereum mainnet first: ERC-7715 is the better fit (MetaMask ships it, permissions are revocable on-chain), but each charge costs about $0.40 in gas at current prices.\n\nThe report is drafted for both; I need the launch chain to finish the recommendation and the decision table.", now - 14 * H, t2.id])
store.inboxAdd("blocked", t2.id, { title: `${t2.id} is blocked: which chain launches first?`, note: "Both standards fit; the launch chain decides the recommendation.", approve: "releases it with your note", reject: "declines it" }, now - 1 * H, "urgent")
const hist = mk({ department: "engineering", title: "Seller dashboard: payout history", goal: "Paginated payout list", project: "acme", state: "in_progress", action: "code.merge.app", now: now - 5 * H })
mk({ department: "gtm", title: "Launch post: settlement in one click", goal: "Draft for the company account", project: "acme", state: "ready_for_verification", action: "content.publish.company", now: now - 4 * H })
mk({ department: "operations", title: "Staging deploy of fee change", goal: "staging runs t/ENG-3", project: "acme", state: "triaged", action: "deploy.staging", now: now - 1 * H })
for (let i = 0; i < 4; i++) { const d = mk({ department: "engineering", title: ["Webhook retry with backoff", "Rate limit on quote endpoint", "Fix rounding in fee()", "Typed errors for settle()"][i], goal: "done", project: "acme", state: "done", action: "code.merge.app", now: now - (40 + i * 9) * H }); store.addVerdict({ ticket_id: d.id, session_id: `v${i}`, at: now - (39 + i * 9) * H, verdict: i === 2 ? "reject" : "approve", overall: 3.2, confidence: i === 3 ? "low" : "high", payload: { summary: "ok", failures: [], gates: [] } }); store.db.run("UPDATE tickets SET branch=? WHERE id=?", ["t/ENG-3", d.id]) }
// D88/D89: a ticket its senior handed back in parts — one done, one a dead end kept with its reason, one held by what it needs
{
  const part = (o: any) => mk({ department: "engineering", project: "acme", action: "code.merge.app", opened_by: "engineering-senior", now: now - 8 * H, ...o })
  const root = mk({ department: "engineering", title: "Bulk payouts", goal: "A seller pays out a batch in one action", project: "acme", state: "triaged", action: "code.merge.app", now: now - 9 * H })
  const schema = part({ title: "Batch payout schema", goal: "Batches are stored with their items", parent: root.id, state: "done", why: `part of ${root.id}: Bulk payouts` })
  const bank = part({ title: "Bulk transfer through the bank API", goal: "One API call pays a batch", parent: root.id, needs: [schema.id], state: "triaged", why: `part of ${root.id}: Bulk payouts` })
  store.transition(bank.id, "blocked", "engineering-senior", "dead end (refuted): the bank API has no bulk endpoint (docs §3); the goal assumes one", now - 6 * H, { end_kind: "refuted" })
  store.transition(bank.id, "declined", "ceo", "confirmed: the bank API has no bulk endpoint; pay the items one by one behind a queue instead", now - 5 * H)
  part({ title: "Batch payout screen", goal: "A seller reviews and confirms a batch", parent: root.id, needs: [schema.id, hist.id], state: "triaged", why: `part of ${root.id}: Bulk payouts` })
}
// D83: a roadmap for acme (the CEO's), tickets under its milestones, and a status line
{
  const ms = (title: string, detail: string, status: "open" | "done" = "open") => store.milestoneAdd({ project: "acme", title, detail, status, ...(status === "done" ? { evidence: "main: src/checkout" } : {}), by: "ceo", now: now - 40 * H }).id
  const m1 = ms("A buyer can pay a seller", "Checkout with card and wallet; the seller sees the payment", "done")
  const m2 = ms("Sellers see what they net", "Settlement fee shown and applied; payout history", "open")
  const m3 = ms("Payments can be refunded", "Full and partial refunds from the seller dashboard")
  ms("Delegated payments for agents", "An agent pays within a spending limit the buyer set")
  ms("Public launch", "Pricing page, launch post, production deploy")
  const all = store.allTickets()
  const put = (re: RegExp, m: number) => { for (const t of all) if (re.test(t.title)) store.setTicketMilestone(t.id, m, t.updated_at) }
  put(/Settlement fee|payout history|Staging deploy/, m2); put(/Webhook|Rate limit|rounding/i, m1); put(/Launch post/, m3)
  store.setMeta("project_status:acme", JSON.stringify({ text: "Checkout works end to end and sellers are paid. The settlement fee is built and verified and waits for your approval to merge; payout history is in progress. Refunds are next. One research question is blocked on which chain launches first.", at: now - 50 * 60_000, by: "ceo" }))
  mk({ department: "engineering", title: "Arcade: leaderboard prototype", goal: "Top ten per game", project: "arcade", state: "triaged", action: "code.merge.app" })
}
const graded: string[] = []
for (let i = 0; i < 18; i++) {
  const at = now - (10 + i) * 24 * H
  const t = mk({ department: i < 12 ? "engineering" : "gtm", title: `Past sample ${i + 1}`, goal: "past sample", project: "acme", state: "done", action: i < 12 ? "code.merge.app" : "content.draft", now: at })
  store.setSubject(t.id, { base_sha: "", commit_sha: "", action: t.action, project: t.project, statement: statementHash(t) })
  store.addVerdict({ ticket_id: t.id, session_id: `v-old-${i}`, at, verdict: i < 12 && i % 5 === 0 ? "reject" : "approve", overall: 3.5, confidence: "high", payload: {} })
  store.addLabel(t, store.verdictFor(t.id)!, "approve", at)
  graded.push(t.id)
}
const roles = [["engineering-senior","senior","claude","opus",0.62,6],["verification-senior","verification","codex","gpt-6-astra",0.58,1],["ceo","ceo","claude","opus",0.31,3],["junior-worker","junior_worker","claude","sonnet",0.09,4],["coo","coo","codex","gpt-6.1-sol",0.12,1]] as const
let n = 0
for (let d = 0; d < 12; d++) for (const [role, kind, engine, model, cost, turns] of roles) { if ((d + turns) % 5 < 2) continue; const id = `s-${d}-${n++}`; const at = now - d * 24 * H - (n % 20) * H; store.startSession({ id, ticket_id: t1.id, parent_session: null, role, kind, department: kind === "verification" ? "verification" : kind === "ceo" || kind === "coo" ? "executive" : "engineering", engine, model, worktree: null, started_at: at, boot_id: "b", release: "r0" }); const c = cost * (0.6 + Math.random()); store.endSession(id, { ended_at: at + 600_000, status: "success", turns, cost_usd: c, cost_source: engine === "codex" ? "price_table" : "engine", report: { ok: true } }); store.charge({ at: at + 600_000, role, department: kind === "verification" ? "verification" : kind === "ceo" || kind === "coo" ? "executive" : "engineering", project: "acme", session_id: id, usd: c, source: "engine" }) }
store.startSession({ id: "s-live", ticket_id: t1.id, parent_session: null, role: "engineering-senior", kind: "senior", department: "engineering", engine: "claude", model: "opus", worktree: null, started_at: now - 7 * 60_000, boot_id: "b", release: "r0" })
// a journal that keeps growing, so the Live tab has something to follow
const script: Array<SessionEvent> = [
  { kind: "started", engineSessionId: "7f3a-seed" },
  { kind: "message", text: "Reading the ticket and the fee module before changing anything." },
  { kind: "tool", name: "Read", ok: true, detail: "packages/seller/src/index.ts" },
  { kind: "tool", name: "Grep", ok: true, detail: "fee\\(" },
  { kind: "command", command: "bun test packages/seller", exitCode: 1 },
  { kind: "message", text: "One test fails on rounding: 97.499 → 97.5 expected. The fee is applied before rounding; moving the rounding to the end." },
  { kind: "file_change", paths: ["packages/seller/src/index.ts"] },
  { kind: "command", command: "bun test packages/seller", exitCode: 0 },
  { kind: "tool", name: "mcp__holdco__ticket_note", ok: true, detail: "rounding moved to settle()" },
  { kind: "tool", name: "Read", ok: false, detail: "governance/strategy.md" },
  { kind: "message", text: "Tests pass. Writing the summary and handing over to Verification." },
]
let k = 0
const tick = () => { if (k < script.length) { appendSessionEvent(dir, "s-live", script[k] as SessionEvent, Date.now()); k++; setTimeout(tick, k < 4 ? 400 : 2500) } }
tick()
store.recordAudit(now - 9 * 24 * H, graded)
spawnSync("git", ["tag", "-a", "rc-1", "-m", "candidate"], { cwd: dir })
store.addRelease("rc-1", now - 20 * H, now + 52 * H, "IMP-4: tighter delegation brief for seniors", "candidate")
store.logAction({ at: now - 30 * H, actor: "kernel", ticket_id: "ENG-4", action: "code.merge.app", effective_tier: "T2", forced_by: [], inputs: {}, outputs: {}, undo: { kind: "revert-merge", repo: app, base: "main", merge: "abc" } })
// D91: one note read at the session's start, one handed over mid-run, one still waiting
store.markSeen([store.addComment(t1.id, "operator", "Round to cents before applying the fee; sellers compare against their invoice.", now - 6 * H)], "s-seed", "start", now - 5 * H)
store.markSeen([store.addComment(t1.id, "operator", "Show the fee as its own line, not folded into the total.", now - 4 * H)], "s-seed", "hook", now - 4 * H + 40_000)
store.addComment(t1.id, "operator", "Before merging, check the invoice PDF uses the same rounding.", now - 1 * H)
git(app, "checkout", "-q", "-b", "t/RES-1")
mkdirSync(NodePath.join(app, "docs/holdco/research"), { recursive: true })
writeFileSync(NodePath.join(app, "docs/holdco/research/RES-1.md"), "# x402 vs ERC-7715 for delegated payments\n\n## Recommendation\n\nStart with **x402** on Base; add ERC-7715 permissions once wallets ship it.\n\n| Criterion | x402 | ERC-7715 |\n|---|---|---|\n| Wallet support today | broad (HTTP) | 2 wallets |\n| Settlement finality | per request | per permission |\n| Agent identity | header | on-chain |\n\n- Sources: [x402 spec](https://x402.org), [ERC-7715](https://eips.ethereum.org/EIPS/eip-7715)\n- Open question: refund path on failed delivery\n")
git(app, "add", "-A"); git(app, "commit", "-qm", "research report"); git(app, "checkout", "-q", "main")
store.db.run("UPDATE tickets SET branch='t/RES-1' WHERE id=?", [t2.id])
// D82: a canned assistant so the chat panel can be tried without a model; the context it would be shown is printed
const seedEngine: Engine = { id: "claude", capabilities: {} as Engine["capabilities"], run: async () => { throw new Error("the seed runs no sessions") },
  ask: async (req) => { await Bun.sleep(2500); console.error(`--- ask context (${req.prompt.length} chars) ---`); return { costUsd: 0.31, output: /first|먼저|티켓|open/i.test(req.prompt.split("THE OPERATOR NOW SAYS:")[1] ?? "")
    ? { answer: `Prepared two changes for you to confirm: ${t1.id} goes to the front of the queue, and a new ticket covers refunds.`, proposals: [{ kind: "set_priority", summary: `${t1.id}: priority 1`, ticket: t1.id, inbox_id: 0, decision: "", department: "", project: "", title: "", goal: "", criteria: [], priority: 1, note: "" }, { kind: "open_ticket", summary: "Open a ticket for refunds on acme", ticket: "", inbox_id: 0, decision: "", department: "engineering", project: config.projects[0]!.id, title: "Refund a settled payment", goal: "A seller can refund a settled payment in full or in part", criteria: ["a full refund returns the net amount and the fee", "a partial refund is capped at what is left", "tests cover both"], priority: 2, note: "" }] }
    : { answer: `acme is about a third of the way through what has a ticket: ${t1.id} is waiting on your approval in the inbox, ${t2.id} is in verification, and nothing is blocked on the plan limits.\n\nWhat moves it: approve inbox #1 and ${t1.id} merges within a tick.`, proposals: [] } } } }
const seedDeps = { root: dir, config: () => config, store, now: () => Date.now(), engines: new Map([["claude" as const, seedEngine]]), allowance: () => 5, env: () => ({}) }
const dash = startDashboard({ root: dir, config: () => config, store, now: () => Date.now(), saveConfig: () => {}, assistant: { ask: (text, channel) => startAsk(seedDeps, text, channel) } }, Number(process.env["PORT"] ?? 7118))
console.log(dash.url)
await new Promise(() => {})

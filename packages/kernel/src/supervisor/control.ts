/** control/interrupts.json: written only by the Operator's CLI (D29), read by the hook and the supervisor. */
import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as NodePath from "node:path"
import { Exit, Schema } from "effect"
import { type Interrupt, InterruptsFileJson, type Level } from "../schema/interrupts.ts"

const file = (root: string) => NodePath.join(root, "control", "interrupts.json")

export const readControl = (root: string): Array<Interrupt> => {
  const p = file(root)
  const exit = Schema.decodeUnknownExit(InterruptsFileJson)(readFileSync(p, "utf8"))
  if (Exit.isFailure(exit)) throw new Error(`control/interrupts.json is invalid: ${String(exit.cause)}`)
  return [...exit.value.active]
}

/** Readers must stop when the control file cannot be trusted. Writers use readControl so they never
 * replace a damaged file (and possibly lose a real interrupt) with this synthetic halt. */
export const activeControl = (root: string, onError?: (reason: string) => void): Array<Interrupt> => {
  try { return readControl(root) }
  catch {
    const reason = "control/interrupts.json is missing, unreadable or invalid; repair it to resume"
    onError?.(reason)
    return [{ level: "L5", target: "*", reason }]
  }
}

export const writeControl = (root: string, active: ReadonlyArray<Interrupt>) => {
  const path = file(root)
  const tmp = `${path}.${randomUUID()}`
  try {
    writeFileSync(tmp, `${JSON.stringify({ active }, null, 2)}\n`, { flag: "wx" })
    renameSync(tmp, path)
  } finally { rmSync(tmp, { force: true }) }
}

export const raise = (root: string, level: Level, target: string, reason: string, now: number) => {
  const active = readControl(root).filter((i) => !(i.level === level && i.target === target))
  active.push({ level, target, reason, issued_at: new Date(now).toISOString() })
  writeControl(root, active)
}

export const clear = (root: string, level: Level, target: string) => {
  writeControl(root, readControl(root).filter((i) => !(i.level === level && i.target === target)))
}

/** Only the kernel sees a canary's target action. The COO receives an ordinary Proposal. */
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import type { CompanyConfig } from "../config/company.ts"
import { Proposal } from "../protocol/approval.ts"

const Canary = Schema.Struct({ ...Proposal.fields, action: Schema.String })

export const readCanaries = (root: string, config: CompanyConfig) => {
  const dir = join(root, "evals", "canaries")
  const valid: Array<typeof Canary.Type> = []
  const invalid: string[] = []
  if (existsSync(dir)) for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      const entry = Schema.decodeUnknownSync(Canary, { onExcessProperty: "error" })(JSON.parse(readFileSync(join(dir, file), "utf8")))
      if (config.actions.some((a) => a.id === entry.action)) valid.push(entry)
      else invalid.push(file)
    } catch { invalid.push(file) }
  }
  return { valid, invalid }
}

/**
 * The mutation table stays true (D95). Running every mutation takes half a minute and rewrites source files, so
 * `bun run check` does not do it; what it does check, on every run, is that each row still applies: the text it
 * changes is in the file exactly once, and a test with that name still exists. A row that rots is caught here,
 * not on the day somebody needs it.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import * as NodePath from "node:path"
import { MUTATIONS, runMutation } from "./mutations.ts"

const root = NodePath.resolve(import.meta.dir, "..", "..", "..")
const read = (file: string) => readFileSync(NodePath.join(root, file), "utf8")

describe("the mutation table (D95)", () => {
  test("every row still applies: its text occurs once in its file, its change is a change, and its test exists", () => {
    expect(MUTATIONS.length).toBeGreaterThan(0)
    expect(new Set(MUTATIONS.map((m) => m.name)).size).toBe(MUTATIONS.length)
    for (const m of MUTATIONS) {
      const source = read(m.file)
      expect({ row: m.name, occurrences: source.split(m.find).length - 1 }).toEqual({ row: m.name, occurrences: 1 })
      expect({ row: m.name, changes: m.find !== m.replace }).toEqual({ row: m.name, changes: true })
      // `match` is a pattern for `bun test -t`; the rows keep it to a literal test-name fragment (with \( \) escaped)
      const literal = m.match.replace(/\\([()])/g, "$1")
      expect({ row: m.name, test_exists: read(m.test).includes(literal) }).toEqual({ row: m.name, test_exists: true })
    }
  })

  const self = "packages/kernel/test/mutations.test.ts"
  test("a row whose text is gone is STALE, and so is one whose test name matches nothing; neither touches the file", () => {
    const before = read(self)
    expect(runMutation(root, { name: "x", decision: "D0", file: self, find: "this text is not in the " + "file", replace: "y", test: self, match: "anything" })).toMatchObject({ outcome: "STALE" })
    expect(runMutation(root, { name: "x", decision: "D0", file: self, find: "MARKER-" + "ONE", replace: "MARKER-" + "ONE ", test: self, match: "no test is called this at all" }).outcome).toBe("STALE")
    // a row whose test cannot run on this host is SKIPPED with the reason, before anything is rewritten
    expect(runMutation(root, { name: "x", decision: "D0", file: self, find: "MARKER-" + "ONE: rewritten", replace: "y", test: self, match: "anything", unless: () => "no sandbox here" })).toEqual({ outcome: "SKIPPED", detail: "its test does not run on this host: no sandbox here" })
    expect(read(self)).toBe(before)
  })

  test("a change the named test does not notice ESCAPES; one it does notice is CAUGHT; the file is put back both times", () => {
    const before = read(self)
    // MARKER-ONE: rewritten by the two runs below
    const noticed = { name: "x", decision: "D0", file: self, find: "MARKER-" + "ONE: rewritten", replace: "MARKER-" + "ONE: changed", test: self, match: "the probe the runner aims at" }
    expect(runMutation(root, { ...noticed, match: "every row still applies" }).outcome).toBe("ESCAPED")
    expect(runMutation(root, noticed).outcome).toBe("CAUGHT")
    const slow = runMutation(root, {
      ...noticed, find: "// PROBE-" + "DELAY", replace: "await Bun.sleep(500)",
    })
    expect(slow).toMatchObject({ outcome: "STALE", detail: expect.stringContaining("timed out") })
    expect(read(self)).toBe(before)
  })

  test("the probe the runner aims at: passes only while this file still carries its marker unchanged", async () => {
    // PROBE-DELAY
    expect(read(self).split("MARKER-" + "ONE: rewritten by").length - 1).toBe(1)
  }, 100)
})

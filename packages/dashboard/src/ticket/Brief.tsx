/**
 * What a ticket asks for, set to be read: the goal, the reason and the done criteria. Agents write these as
 * paragraphs with paths and identifiers in backticks, so they are set as prose (a readable measure and leading,
 * code as code, the writer's own line breaks and lists kept) with the label above each part, and the criteria
 * as a numbered list — a verdict names the criterion it failed.
 */
import { Fragment, type ReactNode } from "react"
import { style } from "../../zyzz.config.ts"
import { t, tx, useLang } from "../i18n.ts"

const st = {
  brief: style({ display: "grid", gap: "lg" }),
  label: style({ fontSize: "sm", fontWeight: 600, color: "muted", letterSpacing: "0.03em !custom", marginBottom: "xs" }),
  prose: style({ fontSize: "md", lineHeight: 1.65, color: "ink", maxWidth: "68ch !custom", wordBreak: "keep-all", overflowWrap: "anywhere", display: "grid", gap: "sm" }),
  p: style({ margin: "0 !custom" }),
  lines: style({ margin: "0 !custom", display: "grid", gap: "xs" }),
  list: style({ margin: "0 !custom", paddingLeft: "20px !custom", display: "grid", gap: "xs" }),
  code: style({ fontFamily: "mono", fontSize: "12.5px !custom", backgroundColor: "kernelSoft", color: "ink", padding: "1px 5px !custom", borderRadius: "sm" }),
  criteria: style({ listStyle: "none", margin: "0 !custom", padding: "0 !custom", display: "grid", gap: "10px !custom", maxWidth: "68ch !custom" }),
  criterion: style({ display: "grid", gridTemplateColumns: "20px 1fr", gap: "sm", alignItems: "baseline" }),
  n: style({ fontFamily: "mono", fontSize: "xs", color: "muted", textAlign: "right", fontVariantNumeric: "tabular-nums" }),
}

/** `code` and **bold** inside a line; everything else is text. */
const inline = (s: string): ReactNode =>
  s.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((part, i) =>
    part.length > 2 && part.startsWith("`") && part.endsWith("`") ? <code key={i} {...st.code()}>{part.slice(1, -1)}</code>
    : part.length > 4 && part.startsWith("**") && part.endsWith("**") ? <b key={i}>{part.slice(2, -2)}</b>
    : <Fragment key={i}>{part}</Fragment>)

const BULLET = /^\s*[-*•]\s+/
const NUMBERED = /^\s*\d+[.)]\s+/

/**
 * Agent-written text as prose. A blank line starts a new paragraph; a single line break starts a new line, set a
 * little apart (notes list options one per line); a run of lines that all start with a bullet or a number is a list.
 */
export const Prose = ({ text }: { text: string | null | undefined }) => {
  const blocks = (text ?? "").replace(/\r/g, "").split(/\n\s*\n/).map((b) => b.split("\n").filter((l) => l.trim() !== "")).filter((b) => b.length)
  return (
    <div {...st.prose()}>
      {blocks.map((lines, i) =>
        lines.every((l) => BULLET.test(l)) ? <ul key={i} {...st.list()}>{lines.map((l, j) => <li key={j}>{inline(l.replace(BULLET, ""))}</li>)}</ul>
        : lines.every((l) => NUMBERED.test(l)) ? <ol key={i} {...st.list()}>{lines.map((l, j) => <li key={j}>{inline(l.replace(NUMBERED, ""))}</li>)}</ol>
        : lines.length === 1 ? <p key={i} {...st.p()}>{inline(lines[0] as string)}</p>
        : <div key={i} {...st.lines()}>{lines.map((l, j) => <div key={j}>{inline(l)}</div>)}</div>)}
    </div>
  )
}

const Part = ({ label, children }: { label: string; children: ReactNode }) => <section><div {...st.label()}>{label}</div>{children}</section>

/** The parts a view has are shown; an empty part is left out rather than shown as a label over nothing. */
export const Brief = ({ goal, why, criteria }: { goal?: string | null; why?: string | null; criteria?: ReadonlyArray<string> }) => {
  useLang()
  return (
    <div {...st.brief()}>
      {goal?.trim() ? <Part label={t("Goal")}><Prose text={tx(goal)} /></Part> : null}
      {why?.trim() ? <Part label={t("Why")}><Prose text={tx(why)} /></Part> : null}
      {criteria?.length ? (
        <Part label={t("Done when")}>
          <ol {...st.criteria()}>{criteria.map((c, i) => <li key={i} {...st.criterion()}><span {...st.n()}>{i + 1}</span><Prose text={tx(c)} /></li>)}</ol>
        </Part>
      ) : null}
    </div>
  )
}

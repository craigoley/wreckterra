import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PlayReport, PlaySession } from "./recorder"

// Compares a play with the last plays of main and says what is new. The same file serves every game.
// It is advice: it never fails, and nothing waits for it.
//
//   node e2e/play/compare.ts <folder with the earlier plays> <report.json>

/** With fewer plays than this, a difference is as likely to be chance as a change. */
const ENOUGH_PLAYS = 5

type Fact = PlaySession["facts"][string]

/** A number, also when it is written as "45%". */
function numberIn(fact: Fact): number {
  if (typeof fact === "number") return fact
  return typeof fact === "string" && /^-?\d+(\.\d+)?%?$/.test(fact) ? Number.parseFloat(fact) : Number.NaN
}

/**
 * What this play did that the earlier ones never did. A fact that was the same every time is news as soon as it moves.
 * A number that moves from play to play is news only when it lies further outside than all of them lie apart,
 * because the same game played twice by the same player gives other numbers.
 */
export function changesSince(earlier: PlayReport[], report: PlayReport): string[] {
  return report.sessions.flatMap((session) => {
    const before = earlier.flatMap((play) => play.sessions.filter(({ name }) => name === session.name))
    const factsOf = ({ finished, facts }: PlaySession): PlaySession["facts"] => ({ "got to the end": finished, ...facts })
    return Object.entries(factsOf(session)).flatMap(([name, now]) => {
      const values = before.map((play) => factsOf(play)[name]).filter((value) => value !== undefined)
      if (values.length < ENOUGH_PLAYS || values.includes(now)) return []
      if (new Set(values).size === 1) return [`${session.name}: "${name}" is ${now}. It was ${values[0]} in each of the last ${values.length} plays of main.`]
      const numbers = values.map(numberIn)
      const [low, high, number] = [Math.min(...numbers), Math.max(...numbers), numberIn(now)]
      const apart = high - low
      if (!(number > high + apart || number < low - apart)) return []
      return [`${session.name}: "${name}" is ${now}. It was between ${low} and ${high} in the last ${values.length} plays of main.`]
    })
  })
}

if (import.meta.main) {
  const [folder, file] = process.argv.slice(2) as [string, string]
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as PlayReport
  const earlier = readdirSync(folder).map((play) => read(join(folder, play, "report.json")))
  const report = read(file)
  const changes = changesSince(earlier, report)
  writeFileSync(file, `${JSON.stringify({ ...report, comparedWith: earlier.map(({ commit }) => commit), changes }, null, 2)}\n`)
  const summary = [
    `### Compared with the last ${earlier.length} plays of main`,
    ...(changes.length > 0 ? changes.map((change) => `- ${change}`)
      : [earlier.length < ENOUGH_PLAYS ? `Too few to compare: it takes ${ENOUGH_PLAYS}.` : "Nothing is out of the ordinary."]),
  ].join("\n")
  console.log(summary)
  if (process.env.GITHUB_ACTIONS) for (const change of changes) console.log(`::notice title=The play changed::${change}`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${summary}\n`)
}

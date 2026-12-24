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
 * What this play did that the earlier ones never did, and what is gone from it. A fact that was the same every time is news as soon as it moves.
 * A number that moves from play to play is news only when it lies further outside than all of them lie apart,
 * because the same game played twice by the same player gives other numbers.
 */
export function changesSince(earlier: PlayReport[], report: PlayReport): string[] {
  const factsOf = ({ finished, facts }: PlaySession): PlaySession["facts"] => ({ "got to the end": finished, ...facts })
  const names = new Set([...earlier, report].flatMap((play) => play.sessions.map(({ name }) => name)))
  return [...names].flatMap((name) => {
    const before = earlier.flatMap((play) => play.sessions.filter((session) => session.name === name)).map(factsOf)
    const session = report.sessions.find((played) => played.name === name)
    const inEach = (times: number) => times >= ENOUGH_PLAYS && times === before.length
    if (!session) return inEach(earlier.length) ? [`${name}: was not played. It was in each of the last ${earlier.length} plays of main.`] : []
    const facts = factsOf(session)
    return [...new Set([...Object.keys(facts), ...before.flatMap(Object.keys)])].flatMap((fact) => {
      const now = facts[fact]
      const values = before.map((play) => play[fact]).filter((value) => value !== undefined)
      if (now === undefined) return inEach(values.length) ? [`${name}: "${fact}" is missing. It was in each of the last ${values.length} plays of main.`] : []
      if (values.length < ENOUGH_PLAYS || values.includes(now)) return []
      if (new Set(values).size === 1) return [`${name}: "${fact}" is ${now}. It was ${values[0]} in each of the last ${values.length} plays of main.`]
      const numbers = values.map(numberIn)
      if (numbers.some(Number.isNaN)) return []
      const [low, high, number] = [Math.min(...numbers), Math.max(...numbers), numberIn(now)]
      const apart = high - low
      if (number <= high + apart && number >= low - apart) return []
      return [`${name}: "${fact}" is ${now}. It was between ${low} and ${high} in the last ${values.length} plays of main.`]
    })
  })
}

if (import.meta.main) {
  const [folder, file] = process.argv.slice(2) as [string, string]
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as PlayReport
  // A play that broke off early can leave no report, or half of one. The others still count.
  const earlier = readdirSync(folder).flatMap((play) => {
    try {
      return [read(join(folder, play, "report.json"))]
    } catch (error) {
      console.log(`::warning title=An earlier play was left out::Run ${play} has no report that can be read (${(error as Error).name}).`)
      return []
    }
  })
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

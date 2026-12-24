import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { writeReport } from "./recorder"

export default function teardown(): void {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const summary = writeReport("Wreckterra", commit)
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
}

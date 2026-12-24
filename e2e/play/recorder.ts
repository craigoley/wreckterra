import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Page } from "@playwright/test"

// Writes down what one play session saw. The same file serves every game that the fleet plays, and
// the fleet reads play-report/report.json, so change its shape in every game and in the reader together.

export const REPORT_DIR = "play-report"
const SESSIONS_DIR = join(REPORT_DIR, "sessions")

export interface PlaySession {
  /** Who plays and how, such as "phone, touch". */
  name: string
  /** What a player would call the result, such as "finished the round". */
  outcome: string
  /** False when the player could not do what they came for. */
  finished: boolean
  seconds: number
  facts: Record<string, string | number | boolean>
  /** What happened, in order, with the second it happened at. */
  events: { at: number; text: string }[]
  /** Uncaught exceptions. */
  crashes: string[]
  consoleErrors: string[]
  failedRequests: string[]
  screenshots: { file: string; caption: string }[]
  frames: {
    renderer: string
    /** Only true on a real graphics card. Software drawing says nothing about how smooth the game is. */
    smoothnessIsReal: boolean
    medianMs: number
    p95Ms: number
    count: number
  }
}

export interface PlayReport {
  version: 1
  game: string
  commit: string
  playedAt: string
  sessions: PlaySession[]
}

const MAX_LINES = 20
/** What a request fails with when the player itself keeps it off the internet: route.abort("blockedbyclient"). */
const OWN_BLOCK = "ERR_BLOCKED_BY_CLIENT"
/** Nothing on a page may hold a player longer than this, or the session would end without its evidence. */
const LONGEST_WAIT_MS = 15_000
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
const percentile = (sorted: number[], share: number) =>
  sorted.length === 0 ? 0 : Math.round(sorted[Math.floor((sorted.length - 1) * share)]! * 10) / 10

export class PlayRecorder {
  private readonly startedAt = Date.now()
  private readonly events: PlaySession["events"] = []
  private readonly crashes = new Set<string>()
  private readonly consoleErrors = new Set<string>()
  private readonly failedRequests = new Set<string>()
  private readonly screenshots: PlaySession["screenshots"] = []
  private readonly frames: number[] = []

  private constructor(
    private readonly page: Page,
    private readonly name: string,
  ) {}

  /** Call before the first page load, so nothing at the start is missed. */
  static async start(page: Page, name: string): Promise<PlayRecorder> {
    const recorder = new PlayRecorder(page, name)
    page.setDefaultTimeout(LONGEST_WAIT_MS)
    // Replaced by finish(). A session that dies on the way is then in the report as one that broke, and not missing.
    recorder.write({ outcome: "stopped before it could tell what happened", finished: false, facts: {} }, "none")
    page.on("pageerror", (error) => recorder.crashes.add(error.message))
    page.on("console", (message) => {
      if (message.type() === "error" && !message.text().includes(OWN_BLOCK)) recorder.consoleErrors.add(message.text())
    })
    page.on("requestfailed", (request) => {
      // The browser cancels requests itself when a page moves on
      const reason = request.failure()?.errorText ?? ""
      if (reason !== "net::ERR_ABORTED" && !reason.includes(OWN_BLOCK)) recorder.failedRequests.add(`${request.method()} ${request.url()} ${reason}`)
    })
    page.on("response", (response) => {
      if (response.status() >= 400) recorder.failedRequests.add(`${response.status()} ${response.url()}`)
    })
    await page.addInitScript(() => {
      const frames: number[] = []
      let last = 0
      const tick = (now: number) => {
        if (last > 0) frames.push(now - last)
        last = now
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
      Object.assign(window, { __playFrames: frames })
    })
    return recorder
  }

  saw(text: string): void {
    this.events.push({ at: Math.round((Date.now() - this.startedAt) / 1000), text })
  }

  async shot(caption: string): Promise<void> {
    await this.keepFrames()
    const file = `${slug(this.name)}-${this.screenshots.length + 1}-${slug(caption).slice(0, 40)}.jpg`
    await this.page.screenshot({ path: join(REPORT_DIR, file), type: "jpeg", quality: 80 })
    this.screenshots.push({ file, caption })
  }

  /** A page load drops the frame times, so every picture saves the ones so far. */
  private async keepFrames(): Promise<void> {
    this.frames.push(
      ...(await this.page.evaluate(() => (window as unknown as { __playFrames?: number[] }).__playFrames?.splice(0) ?? [])),
    )
  }

  /** Call from `finally`, so that a session that broke still leaves its evidence. */
  async finish(result: Pick<PlaySession, "outcome" | "finished" | "facts">): Promise<PlaySession> {
    await this.keepFrames()
    const renderer = await this.page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl")
      const info = gl?.getExtension("WEBGL_debug_renderer_info")
      return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "none"
    })
    return this.write(result, renderer)
  }

  private write(result: Pick<PlaySession, "outcome" | "finished" | "facts">, renderer: string): PlaySession {
    const sorted = [...this.frames].sort((a, b) => a - b)
    const session: PlaySession = {
      name: this.name,
      ...result,
      seconds: Math.round((Date.now() - this.startedAt) / 1000),
      events: this.events,
      crashes: [...this.crashes].slice(0, MAX_LINES),
      consoleErrors: [...this.consoleErrors].slice(0, MAX_LINES),
      failedRequests: [...this.failedRequests].slice(0, MAX_LINES),
      screenshots: this.screenshots,
      frames: {
        renderer,
        smoothnessIsReal: renderer !== "none" && !/swiftshader|llvmpipe|software/i.test(renderer),
        medianMs: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        count: sorted.length,
      },
    }
    writeFileSync(join(SESSIONS_DIR, `${slug(this.name)}.json`), JSON.stringify(session, null, 2))
    return session
  }
}

export function clearReport(): void {
  rmSync(REPORT_DIR, { recursive: true, force: true })
  mkdirSync(SESSIONS_DIR, { recursive: true })
}

/** Joins the sessions into the one file that the fleet reads, and returns a summary for people. */
export function writeReport(game: string, commit: string): string {
  const files = readdirSync(SESSIONS_DIR).sort()
  const sessions = files.map((file) => JSON.parse(readFileSync(join(SESSIONS_DIR, file), "utf8")) as PlaySession)
  const report: PlayReport = { version: 1, game, commit, playedAt: new Date().toISOString(), sessions }
  writeFileSync(join(REPORT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`)
  return [
    `## ${game}, played at ${commit.slice(0, 9)}`,
    ...sessions.flatMap((session) => [
      `### ${session.name}: ${session.outcome}`,
      ...Object.entries(session.facts).map(([name, value]) => `- ${name}: ${value}`),
      ...session.crashes.map((text) => `- CRASH: ${text}`),
      ...session.consoleErrors.map((text) => `- console error: ${text}`),
      ...session.failedRequests.map((text) => `- failed request: ${text}`),
      session.frames.smoothnessIsReal
        ? `- frames: ${session.frames.medianMs} ms median, ${session.frames.p95Ms} ms at 95%`
        : "- frame rate not judged: drawn in software",
    ]),
  ].join("\n")
}

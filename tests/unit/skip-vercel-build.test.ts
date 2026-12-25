// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = resolve("scripts/skip-vercel-build.sh");
let repo: string;
const git = (args: string[], env: Record<string, string> = {}) => execFileSync("git", args, { cwd: repo, encoding: "utf8",
  env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com",
    GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com", ...env } }).trim();

/** Writes one file and commits it. A squash merge is committed by GitHub, with the pull request's number in the title. */
function commit(path: string, text: string, title = "change", committer = "a@example.com") {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
  git(["add", "-A"]);
  git(["commit", "-qm", title], { GIT_COMMITTER_EMAIL: committer });
  return git(["rev-parse", "HEAD"]);
}
const squashMerge = (path: string, text: string) => commit(path, text, "feat: a change (#7)", "noreply@github.com");
const skips = (previous: string, env = "production") =>
  spawnSync("bash", [script], { cwd: repo, env: { ...process.env, VERCEL_ENV: env, VERCEL_GIT_PREVIOUS_SHA: previous } }).status === 0;

let first: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "skip-build-"));
  git(["init", "-q"]);
  first = squashMerge("src/game.ts", "one");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

it("Vercel runs the skip rule", () => {
  expect(JSON.parse(readFileSync("vercel.json", "utf8")).ignoreCommand).toBe("bash scripts/skip-vercel-build.sh");
});

it.each(["plan/tasks.d/A-T1.yaml", "docs/notes.md", ".github/workflows/ci.yml", ".remudero/settings.yaml", "README.md"])(
  "a commit that changes only %s skips the build", (path) => {
    commit(path, "text");
    expect(skips(first)).toBe(true);
  });

it.each(["src/game.ts", "src/story.md", "src/plan/route.ts", "public/docs/help.html", "package.json", "vercel.json"])(
  "a commit that changes %s builds", (path) => {
    commit(path, "two");
    expect(skips(first)).toBe(false);
  });

it("a site change that is not live yet still builds when a plan change follows it", () => {
  commit("src/game.ts", "two");
  commit("plan/a.yaml", "text");
  expect(skips(first)).toBe(false);
});

it("a quick revert builds, because the change it undoes may still go live", () => {
  commit("src/game.ts", "two");
  commit("src/game.ts", "one");
  expect(skips(first)).toBe(false);
});

it("the same commit again builds", () => {
  const redeployed = commit("plan/a.yaml", "text");
  expect(skips(redeployed)).toBe(false);
});

it.each(["", "0123456789012345678901234567890123456789"])("production builds when the last deployment is unknown (%s)", (previous) => {
  commit("plan/a.yaml", "text");
  expect(skips(previous)).toBe(false);
});

it("a new branch is compared with the merge on main that it started from", () => {
  commit("plan/a.yaml", "text");
  expect(skips("", "preview")).toBe(true);
  commit("src/game.ts", "two");
  commit("plan/a.yaml", "more");
  expect(skips("", "preview")).toBe(false);
});

it("a new branch that starts with an edit on GitHub's site is compared with the merge before it", () => {
  commit("plan/a.yaml", "text", "edited on the web", "noreply@github.com");
  expect(skips("", "preview")).toBe(true);
});

it("an edit on GitHub's site is not taken for the merge when its title ends in a pull request's number", () => {
  commit("plan/a.yaml", "text", "docs: follow up (#269)", "noreply@github.com");
  expect(skips("", "preview")).toBe(true);
});

it("a site change made on GitHub's site builds when its title ends in a pull request's number", () => {
  commit("src/game.ts", "changed on the web", "fix: follow up (#269)", "noreply@github.com");
  expect(skips("", "preview")).toBe(false);
});

it("a branch restarted from main builds, because its preview may still show the dropped work", () => {
  commit("plan/a.yaml", "text");
  expect(skips("0123456789012345678901234567890123456789", "preview")).toBe(false);
});

it("a new branch builds when no merge on main is found", () => {
  rmSync(join(repo, ".git"), { recursive: true });
  git(["init", "-q"]);
  commit("src/game.ts", "one", "feat: edited on the web", "noreply@github.com");
  commit("plan/a.yaml", "text");
  expect(skips("", "preview")).toBe(false);
});

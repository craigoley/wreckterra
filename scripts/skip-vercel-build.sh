#!/usr/bin/env bash
# Vercel's Ignored Build Step: exit 0 skips the build, exit 1 runs it. A skipped build costs nothing and its
# check still passes. This skips a commit that changes only files the site is not built from (listed below).
# Any doubt builds. Vercel clones only the last 10 commits, so a base may be missing.
# The same file is in every managed repository; core's docs/fleet-standard.md explains it.
unused=(':(exclude,top)plan' ':(exclude,top)docs' ':(exclude,top).github' ':(exclude,top).remudero' ':(exclude,top,glob)*.md')
same() { git diff --quiet "$1" "$2" -- ':(top)' "${unused[@]}" 2>/dev/null; } # false when a commit is missing

base="$VERCEL_GIT_PREVIOUS_SHA" # the last successful deployment of this branch
if [ "$VERCEL_ENV" = "preview" ] && [ -z "$base" ]; then
  # A new branch has no deployment yet. Compare with the newest squash merge on main before HEAD. GitHub commits
  # those and ends the title with the pull request's number, which tells them from Dependabot's and web edits'
  # commits. HEAD is left out, because a web edit may have such a title too. A branch that has a deployment is
  # never compared with main: its preview may show other work.
  base=$(git log --first-parent --no-merges --committer='<noreply@github.com>' --format='%H %s' HEAD^ | grep -m1 -E ' \(#[0-9]+\)$' | cut -d' ' -f1)
fi
# The same commit again is a redeploy, for example to pick up a new setting, so it builds. A quick revert
# matches the last deployment while the change it undoes is still building, so HEAD^ is compared too.
if [ -n "$base" ] && [ "$base" != "$(git rev-parse HEAD)" ] && same "$base" HEAD && same HEAD^ HEAD; then
  echo "Nothing the site is built from changed since $base: skipping this build."
  exit 0
fi
exit 1

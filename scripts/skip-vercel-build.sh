#!/usr/bin/env bash
# Vercel's Ignored Build Step: exit 0 skips the build, exit 1 runs it. A skipped build costs nothing and its
# check still passes. This skips a commit that changes only files the site is not built from (listed below).
# Any doubt builds. Vercel clones only the last 10 commits, so a base may be missing.
# The same file is in every managed repository; core's docs/fleet-standard.md explains it.
unused=(':(exclude,top)plan' ':(exclude,top)docs' ':(exclude,top).github' ':(exclude,top).remudero' ':(exclude,top,glob)*.md')
same() { git diff --quiet "$1" "$2" -- ':(top)' "${unused[@]}" 2>/dev/null; } # false when a commit is missing

# The last successful deployment of this branch. A new branch has none, so its first commit builds.
base="$VERCEL_GIT_PREVIOUS_SHA"
# The same commit again is a redeploy, for example to pick up a new setting, so it builds. A quick revert
# matches the last deployment while the change it undoes is still building, so HEAD^ is compared too.
if [ -n "$base" ] && [ "$base" != "$(git rev-parse HEAD)" ] && same "$base" HEAD && same HEAD^ HEAD; then
  echo "Nothing the site is built from changed since $base: skipping this build."
  exit 0
fi
exit 1

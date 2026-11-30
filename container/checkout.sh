#!/bin/sh
set -eu
remote=$1 ref=$2 branch=$3 root=${4:-/workspace}
if test -f "$root/ready"; then exit 0; fi
# Never replace an existing checkout, even if setup was interrupted.
if test -e "$root/repo" || test -L "$root/repo"; then
  echo 'Workspace exists without a ready marker; inspect it before recovery' >&2
  exit 1
fi
phase() { printf '%s\n' "$1" > "$root/checkout-phase"; }
setup=$(mktemp -d "$root/setup.XXXXXX")
trap 'rm -rf "$setup"' EXIT
phase partial_fetch
git init "$setup/repo"
git -C "$setup/repo" remote add origin "$remote"
# The default branch is fetched too, as origin/<default> and origin/HEAD, so `origin/main..HEAD`
# and merge bases with it work even when the checkout is pinned to another branch or a commit.
default=$(git -C "$setup/repo" ls-remote --symref -- origin HEAD | sed -n 's|^ref: refs/heads/\(.*\)	HEAD$|\1|p')
# Git handles HEAD, branches, tags and exact revisions without a separate lookup. FETCH_HEAD's
# first line, which checkout uses, is the first refspec: $ref.
set -- "$ref" ${default:+"+refs/heads/$default:refs/remotes/origin/$default"}
# A blobless partial clone: every commit and tree, but file contents only when something reads
# them (checkout, diff, blame), fetched on demand through the same remote. History, parents and
# merge bases work like a full clone, and later fetches keep the filter. The whole checkout has
# 120 seconds (src/sandbox.ts), so a repository with too much history to fetch in time falls back
# to the latest commit only, as checkouts did before.
if ! timeout 45 git -C "$setup/repo" -c protocol.file.allow=never fetch --filter=blob:none --no-tags -- origin "$@"; then
  phase shallow_fetch
  git -C "$setup/repo" -c protocol.file.allow=never fetch --depth=1 --no-tags -- origin "$@"
fi
if test -n "$default"; then
  git -C "$setup/repo" symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$default"
fi
phase git_checkout_branch
git -C "$setup/repo" checkout -b "$branch" FETCH_HEAD
git -C "$setup/repo" config user.name 'Dolly'
git -C "$setup/repo" config user.email 'dolly@users.noreply.github.com'
mv "$setup/repo" "$root/repo"
phase ready
touch "$root/ready"

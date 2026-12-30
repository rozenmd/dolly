#!/bin/sh
set -eu
remote=$1 ref=$2 branch=$3 root=${4:-/workspace}
if test -f "$root/ready"; then
  printf '%s\n' 'checkout: reused'
  if test -f "$root/checkout-source"; then cat "$root/checkout-source"; fi
  exit 0
fi
# Never replace an existing checkout, even if setup was interrupted.
if test -e "$root/repo" || test -L "$root/repo"; then
  echo 'Workspace exists without a ready marker; inspect it before recovery' >&2
  exit 1
fi
phase() { printf '%s\n' "$1" > "$root/checkout-phase"; }
setup=$(mktemp -d "$root/setup.XXXXXX")
trap 'rm -rf "$setup"' EXIT
phase partial_fetch
printf '%s\n' 'checkout: fresh'
git init -q "$setup/repo"
git -C "$setup/repo" remote add origin "$remote"
# The default branch is fetched too, as origin/<default> and origin/HEAD, so `origin/main..HEAD`
# and merge bases with it work even when the checkout is pinned to another branch or a commit.
workref=
if test "${DOLLY_CHECKOUT_BASE_ONLY:-}" != 1; then workref="refs/heads/$branch"; fi
advertised=$(git -C "$setup/repo" ls-remote --symref -- origin HEAD ${workref:+"$workref"})
default=$(printf '%s\n' "$advertised" | sed -n 's|^ref: refs/heads/\(.*\)	HEAD$|\1|p')
empty= pinned=
case "$ref" in
  refs/heads/*) ;;
  refs/* | tags/*) pinned=1 ;;
  *) if printf '%s\n' "$ref" | grep -Eiq '^([0-9a-f]{40}|[0-9a-f]{64})$'; then pinned=1; fi ;;
esac
if test -z "$pinned" && ! printf '%s\n' "$advertised" | grep -q '^[0-9a-f]'; then
  remaining=$(git -C "$setup/repo" ls-remote -- origin) || exit 1
  if ! printf '%s\n' "$remaining" | grep -q '^[0-9a-f]'; then empty=1; fi
fi
# Git handles HEAD, branches, tags and exact revisions without a separate lookup. FETCH_HEAD's
# first line, which checkout uses, is the first refspec: $ref.
source=$ref kind=base upstream=
set -- "$ref"
if test -n "$workref" && printf '%s\n' "$advertised" | awk -F '\t' -v ref="$workref" '$2 == ref { found = 1 } END { exit !found }'; then
  upstream="refs/remotes/origin/$branch"
  source="origin/$branch" kind=branch
  set -- "$workref:$upstream"
fi
if test -n "$default" && test "$upstream" != "refs/remotes/origin/$default"; then
  set -- "$@" "+refs/heads/$default:refs/remotes/origin/$default"
fi
# A blobless partial clone: every commit and tree, but file contents only when something reads
# them (checkout, diff, blame), fetched on demand through the same remote. History, parents and
# merge bases work like a full clone, and later fetches keep the filter. The whole checkout has
# 120 seconds (src/sandbox.ts), so a repository with too much history to fetch in time falls back
# to the latest commit only, as checkouts did before.
if test -z "$empty"; then
  if ! timeout 45 git -C "$setup/repo" -c protocol.file.allow=never fetch --filter=blob:none --no-tags -- origin "$@"; then
    phase shallow_fetch
    if ! git -C "$setup/repo" -c protocol.file.allow=never fetch --depth=1 --no-tags -- origin "$@"; then
      case "$ref" in
        HEAD | "$default" | "refs/heads/$default") ;;
        *)
          if test -n "$default"; then
            printf 'checkout: could not fetch ref %s; the remote default branch is %s. This session keeps its configured ref; start a new session with ref %s or no ref\n' "$ref" "$default" "$default" >&2
          fi
          ;;
      esac
      exit 1
    fi
  fi
fi
if test -z "$empty" && test -n "$default"; then
  git -C "$setup/repo" symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$default"
fi
phase git_checkout_branch
if test -n "$empty"; then
  git -C "$setup/repo" checkout -b "$branch"
elif test -n "$upstream"; then
  git -C "$setup/repo" checkout -b "$branch" --track "$upstream"
else
  git -C "$setup/repo" checkout -b "$branch" FETCH_HEAD
fi
git -C "$setup/repo" config user.name 'Dolly'
git -C "$setup/repo" config user.email 'dolly@users.noreply.github.com'
printf 'checkout-source: %s\n' "$source" > "$root/checkout-source"
mv "$setup/repo" "$root/repo"
phase ready
touch "$root/ready"
printf 'checkout-source: %s\n' "$kind"

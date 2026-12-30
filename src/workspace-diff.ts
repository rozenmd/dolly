export const WORKSPACE_DIFF_SCRIPT =
  'base=$(git rev-parse -q --verify HEAD) || base=$(git hash-object -t tree /dev/null) || exit; git diff --binary "$base" --';

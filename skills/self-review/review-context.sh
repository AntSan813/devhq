#!/usr/bin/env bash
# What self-review reads: the files each repo of this workspace changes
# against its base, committed and uncommitted, then the full diffs.
#
# A review runs once the work is committed, so a working-tree-only diff is
# empty by then and the review passes on nothing. Diffing against the base is
# what makes the review real, and anything that keeps the committed part out
# is said out loud, because an empty context looks exactly like a clean review.
#
# Run it from the workspace, or from inside one of its repos. The script is
# linked into ~/.agents/skills, so its own path says nothing about the
# workspace: devhq says which workspace holds this folder and each project's
# base branch (`devhq workspace status --json`), never a line rendered into an
# instructions file.

# The patch must be a patch, whatever the developer's config says: `diff.external`
# replaces it with whatever that program prints, and `color.ui = always` colours
# output that is being piped into the review. Either leaves the reviewer reading
# something other than the branch's change.
diffopts=(--no-color --no-ext-diff)

here=$(pwd -P)
root=""          # the workspace folder holding $here, resolved
root_project=""  # the project whose workspace it is
bases=""         # "<project>\t<base branch>" lines, from devhq
unknown_why=""   # why no workspace (and so no base) is known

if ! command -v devhq >/dev/null 2>&1; then
  unknown_why="devhq isn't on the PATH"
elif ! command -v jq >/dev/null 2>&1; then
  unknown_why="jq isn't installed, so devhq's answer can't be read"
else
  # --no-fetch: each repo's own base is refreshed below, and only that one.
  status=$(devhq workspace status --json --no-fetch 2>/dev/null | head -n 1)
  if ! printf '%s' "$status" | jq -e '.ok == true' >/dev/null 2>&1; then
    why=$(printf '%s' "$status" | jq -r '.error.message // empty' 2>/dev/null)
    unknown_why="devhq workspace status failed${why:+: $why}"
  else
    bases=$(printf '%s' "$status" | jq -r '.projects[] | [.project, .baseBranch] | @tsv')
    # The deepest workspace whose folder is this one or holds it. Both sides
    # resolved, so a symlinked home or temp folder still matches.
    while IFS=$'\t' read -r dir project; do
      [ -n "$dir" ] || continue
      resolved=$(cd "$dir" 2>/dev/null && pwd -P) || continue
      case "$here/" in
        "$resolved"/*)
          if [ ${#resolved} -gt ${#root} ]; then
            root=$resolved
            root_project=$project
          fi
          ;;
      esac
    done < <(printf '%s' "$status" | jq -r '.projects[] | .project as $p | .workspaces[] | [.dir, $p] | @tsv')
    [ -n "$root" ] || unknown_why="devhq knows no workspace holding $here"
  fi
fi

base_of_project() {
  printf '%s\n' "$bases" | awk -F'\t' -v p="$1" '$1 == p { print $2; exit }'
}

# The repos to read, relative to the folder the script then works in. A
# folder workspace keeps each repo in a folder named after its project; a lone
# worktree is itself the repo. With no workspace known, the repo holding this
# folder, else the repos right under it.
repos=()
if [ -n "$root" ]; then
  cd "$root" || exit 1
elif top=$(git rev-parse --show-toplevel 2>/dev/null); then
  cd "$top" || exit 1
fi
if [ -e .git ]; then
  repos=(.)
else
  for dir in */; do
    [ -e "$dir.git" ] && repos+=("${dir%/}")
  done
fi

if [ ${#repos[@]} -eq 0 ]; then
  echo "(no git repos found under $PWD — nothing to review)"
  exit 0
fi

files_section=""
diff_section=""

for repo in "${repos[@]}"; do
  if [ "$repo" = . ]; then
    label="$(basename "$PWD")/"
    project=$root_project
  else
    label="$repo/"
    project=$repo
  fi

  base=""
  [ -n "$root" ] && base=$(base_of_project "$project")
  range=""
  reason=""
  note=""
  if [ -z "$root" ]; then
    note="(base branch unknown: $unknown_why — showing the working tree only)"
  elif [ -z "$base" ]; then
    note="(base branch unknown: devhq knows no project named $project — showing the working tree only)"
  else
    # A stale origin/<base> shows a larger diff, not a wrong one, and refreshing
    # it is cheap. Git must never stop to ask for credentials here. A refresh
    # that fails says so: the diff below then reads as current when it is not,
    # and commits merged upstream since the last fetch come out as this branch's
    # work. Only stderr is captured: a successful `fetch --quiet` still says
    # things that are true of the remote rather than of this branch. The refspec
    # names where it goes: a bare `fetch origin <base>` updates origin/<base>
    # only when the clone's fetch refspec covers it (not in a --single-branch or
    # shallow clone of another branch), and otherwise succeeds having written
    # FETCH_HEAD alone, leaving origin/<base> silently stale.
    if ! fetch_err=$(GIT_TERMINAL_PROMPT=0 git -C "$repo" fetch --quiet origin "+refs/heads/$base:refs/remotes/origin/$base" 2>&1 >/dev/null); then
      reason=${fetch_err%%$'\n'*}
      note="(base refresh failed${reason:+: $reason} — origin/$base may be stale)"
    fi
    # Probe with the operation itself, never a proxy for it: `rev-parse` proves
    # only that the ref exists, while a shallow clone or an unrelated history
    # resolves origin/<base> and still fails the diff with "no merge base",
    # which would print as an empty context, the silence this script exists to
    # prevent. Three dots, so the range is the branch's own commits and never
    # the base's newer ones.
    #
    # Stdout goes to /dev/null and the listing below runs the same diff again
    # (it reads trees, not blobs). Folding the two with `2>&1` is what must not
    # happen: `--name-only` writes warnings there while still succeeding
    # (rename detection over its limit), and each would read as a changed path.
    if base_err=$(git -C "$repo" diff --name-only "origin/$base...HEAD" 2>&1 >/dev/null); then
      range="origin/$base...HEAD"
    else
      reason=${base_err%%$'\n'*}
      note+=${note:+$'\n'}"(cannot diff against origin/$base${reason:+: $reason} — showing the working tree only)"
    fi
  fi

  files=$(
    {
      [ -n "$range" ] && git -C "$repo" diff --name-only "$range"
      git -C "$repo" diff --name-only
      git -C "$repo" diff --cached --name-only
      git -C "$repo" ls-files --others --exclude-standard
    } 2>/dev/null | awk '!seen[$0]++'
  )
  diff=$(
    {
      [ -n "$range" ] && git -C "$repo" diff "${diffopts[@]}" "$range"
      git -C "$repo" diff "${diffopts[@]}"
      git -C "$repo" diff --cached "${diffopts[@]}"
    } 2>/dev/null
  )

  [ -z "$files" ] && [ -z "$note" ] && continue

  block="=== $label ==="
  [ -n "$note" ] && block+=$'\n'"$note"
  [ -n "$files" ] && block+=$'\n'"$files"
  files_section+="$block"$'\n\n'
  [ -n "$diff" ] && diff_section+="=== DIFF: $label ==="$'\n'"$diff"$'\n\n'
done

# All file lists first, then all diffs: the map before the territory.
printf '%s' "$files_section"
printf '%s' "$diff_section"

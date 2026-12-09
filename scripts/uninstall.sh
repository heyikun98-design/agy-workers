#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: uninstall.sh [--dry-run] [--with-rules]

Remove only codex-worker, dsh-worker, and workers-hub under AGY_PLUGINS_DIR (default:
~/.gemini/config/plugins). User data and credentials are left untouched.
With --with-rules, also remove the three bundled rules from AGY_RULES_DIR
(default: ~/.gemini/config/rules).
HELP
}

dry_run=false
with_rules=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    --with-rules) with_rules=true ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done

plugins_dir="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
rules_dir="${AGY_RULES_DIR:-$HOME/.gemini/config/rules}"
normalize_path() {
  local path="$1" existing suffix remaining component normalized_suffix=""
  [[ "$path" == /* ]] || path="$PWD/$path"
  while [[ "$path" != "/" && "$path" == */ ]]; do path="${path%/}"; done
  existing="$path"
  suffix=""
  while [[ ! -d "$existing" ]]; do
    if [[ "$existing" == "/" || -z "$existing" ]]; then
      echo "Cannot resolve path: $path" >&2
      return 1
    fi
    component="${existing##*/}"
    suffix="/$component$suffix"
    existing="${existing%/*}"
    [[ -n "$existing" ]] || existing="/"
  done
  existing="$(cd -P -- "$existing" && pwd -P)" || return 1
  remaining="${suffix#/}"
  while [[ -n "$remaining" ]]; do
    component="${remaining%%/*}"
    if [[ "$remaining" == */* ]]; then remaining="${remaining#*/}"; else remaining=""; fi
    case "$component" in
      ''|.) ;;
      ..)
        printf 'Cannot resolve path through a missing directory: %s\n' "$path" >&2
        return 1 ;;
      *) normalized_suffix="$normalized_suffix/$component" ;;
    esac
  done
  existing="${existing%/}$normalized_suffix"
  printf '%s\n' "${existing:-/}"
}

reject_overlap() {
  local target="$1" protected="$2" kind="$3"
  if [[ "$target" == / || "$protected" == / || "$target" == "$protected" || "$target" == "$protected/"* || "$protected" == "$target/"* ]]; then
    printf 'Refusing unsafe %s directory: %s overlaps protected path %s\n' "$kind" "$target" "$protected" >&2
    return 1
  fi
}

plugins_dir="$(normalize_path "$plugins_dir")"
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
codex_home="$(normalize_path "$HOME/.codex")"
dsh_home="$(normalize_path "$HOME/.dsh")"
reject_overlap "$plugins_dir" "$repo_root/plugins" plugin
reject_overlap "$plugins_dir" "$codex_home" plugin
reject_overlap "$plugins_dir" "$dsh_home" plugin
if [[ "$with_rules" == true ]]; then
  rules_dir="$(normalize_path "$rules_dir")"
  rules_source="$(normalize_path "$repo_root/examples/rules")"
  reject_overlap "$rules_dir" "$rules_source" rule
  reject_overlap "$rules_dir" "$codex_home" rule
  reject_overlap "$rules_dir" "$dsh_home" rule
fi

for name in codex-worker dsh-worker workers-hub; do
  target="$plugins_dir/$name"
  if [[ -L "$target" || -d "$target" ]]; then
    if [[ "$dry_run" == true ]]; then
      printf 'Would remove %s\n' "$target"
    else
      rm -rf -- "$target"
      printf 'Removed %s\n' "$target"
    fi
  elif [[ -e "$target" ]]; then
    printf 'Skipping non-directory target: %s\n' "$target" >&2
  else
    printf 'Not installed: %s\n' "$target"
  fi
done
if [[ "$with_rules" == true ]]; then
  for name in worker-swarm-routing.md no-custom-agents.md worker-delegation-hygiene.md; do
    target="$rules_dir/$name"
    if [[ -L "$target" || -f "$target" ]]; then
      if [[ "$dry_run" == true ]]; then
        printf 'Would remove %s\n' "$target"
      else
        rm -- "$target"
        printf 'Removed %s\n' "$target"
      fi
    elif [[ -e "$target" ]]; then
      printf 'Skipping non-file rule target: %s\n' "$target" >&2
    else
      printf 'Not installed: %s\n' "$target"
    fi
  done
else
  echo 'Rules were kept. Use --with-rules to remove the three bundled rules.'
fi
if [[ "$dry_run" == true ]]; then
  echo 'Dry run complete; no files were changed.'
fi
echo 'User data and credentials under ~/.codex and ~/.dsh were not touched.'

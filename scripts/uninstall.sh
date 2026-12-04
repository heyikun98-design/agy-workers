#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: uninstall.sh [--dry-run]

Remove only codex-worker and dsh-worker under AGY_PLUGINS_DIR (default:
~/.gemini/config/plugins). User data and credentials are left untouched.
HELP
}

dry_run=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done

plugins_dir="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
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
  existing="$(cd -P -- "$existing" && pwd -P)"
  remaining="${suffix#/}"
  while [[ -n "$remaining" ]]; do
    component="${remaining%%/*}"
    if [[ "$remaining" == */* ]]; then remaining="${remaining#*/}"; else remaining=""; fi
    case "$component" in
      ''|.) ;;
      ..) normalized_suffix="${normalized_suffix%/*}" ;;
      *) normalized_suffix="$normalized_suffix/$component" ;;
    esac
  done
  existing="${existing%/}$normalized_suffix"
  printf '%s\n' "${existing:-/}"
}

reject_overlap() {
  local target="$1" protected="$2"
  if [[ "$target" == "$protected" || "$target" == "$protected/"* || "$protected" == "$target/"* ]]; then
    printf 'Refusing unsafe plugin directory: %s overlaps protected path %s\n' "$target" "$protected" >&2
    return 1
  fi
}

plugins_dir="$(normalize_path "$plugins_dir")"
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
protected_paths=(
  "$repo_root/plugins"
  "$(normalize_path "$HOME/.codex")"
  "$(normalize_path "$HOME/.dsh")"
)
for protected in "${protected_paths[@]}"; do
  reject_overlap "$plugins_dir" "$protected"
done

for name in codex-worker dsh-worker; do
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
if [[ "$dry_run" == true ]]; then
  echo 'Dry run complete; no files were changed.'
fi
echo 'User data and credentials under ~/.codex and ~/.dsh were not touched.'

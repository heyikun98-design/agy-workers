#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: install.sh [--copy] [--dry-run]

Install codex-worker and dsh-worker into AGY_PLUGINS_DIR, defaulting to
~/.gemini/config/plugins. The default installation uses symlinks.
HELP
}

copy_mode=false
dry_run=false
for arg in "$@"; do
  case "$arg" in
    --copy) copy_mode=true ;;
    --dry-run) dry_run=true ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd -- "$script_dir/.." && pwd -P)"
plugins_dir="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"

if ! command -v node >/dev/null 2>&1; then
  echo 'Error: Node.js >=20 is required. Install Node.js 20 or later and retry.' >&2
  exit 1
fi
node_version="$(node --version 2>/dev/null || true)"
if [[ ! "$node_version" =~ ^v([0-9]+)\. ]] || (( BASH_REMATCH[1] < 20 )); then
  printf 'Error: Node.js >=20 is required (found %s). Upgrade Node.js and retry.\n' "${node_version:-unknown}" >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo 'Error: Git is required. Install Git and retry.' >&2
  exit 1
fi

plugin_names=(codex-worker dsh-worker)
sources=("$repo_root/plugins/codex-worker" "$repo_root/plugins/dsh-worker")
# Validate every destination before changing either one, so a conflict cannot
# leave a partially installed pair.
for i in "${!plugin_names[@]}"; do
  name="${plugin_names[$i]}"
  source="${sources[$i]}"
  target="$plugins_dir/$name"
  if [[ ! -d "$source" ]]; then
    printf 'Error: plugin source is missing: %s\n' "$source" >&2
    exit 1
  fi
  if [[ -e "$target" || -L "$target" ]]; then
    target_real="$(cd -- "$target" 2>/dev/null && pwd -P || true)"
    if [[ "$target_real" != "$source" ]]; then
      printf 'Error: refusing to overwrite existing target: %s\nResolve it manually, then rerun install.\n' "$target" >&2
      exit 1
    fi
    printf 'Already installed from this repository: %s\n' "$target"
  fi
done

for i in "${!plugin_names[@]}"; do
  name="${plugin_names[$i]}"
  source="${sources[$i]}"
  target="$plugins_dir/$name"
  if [[ -e "$target" || -L "$target" ]]; then
    continue
  elif [[ "$dry_run" == true ]]; then
    if [[ "$copy_mode" == true ]]; then
      printf 'Would copy %s to %s\n' "$source" "$target"
    else
      printf 'Would symlink %s to %s\n' "$source" "$target"
    fi
  elif [[ "$copy_mode" == true ]]; then
    mkdir -p -- "$plugins_dir"
    cp -R -- "$source" "$target"
    printf 'Copied %s to %s\n' "$name" "$target"
  else
    mkdir -p -- "$plugins_dir"
    ln -s -- "$source" "$target"
    printf 'Linked %s to %s\n' "$name" "$target"
  fi
done

if [[ "$dry_run" == true ]]; then
  echo 'Dry run complete; no files were changed.'
fi
cat <<'HELP'
Next: open Antigravity and enable both plugins under Customizations → Installed.
HELP

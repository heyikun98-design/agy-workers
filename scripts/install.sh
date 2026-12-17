#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: install.sh [--copy] [--dry-run] [--with-rules]

Install codex-worker, dsh-worker, and workers-hub into AGY_PLUGINS_DIR, defaulting to
~/.gemini/config/plugins. The default installation uses symlinks.
With --with-rules, also install three recommended rules into AGY_RULES_DIR,
defaulting to ~/.gemini/config/rules.
HELP
}

copy_mode=false
dry_run=false
with_rules=false
for arg in "$@"; do
  case "$arg" in
    --copy) copy_mode=true ;;
    --dry-run) dry_run=true ;;
    --with-rules) with_rules=true ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd -- "$script_dir/.." && pwd -P)"
plugins_dir="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
rules_dir="${AGY_RULES_DIR:-$HOME/.gemini/config/rules}"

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

names=(codex-worker dsh-worker workers-hub)
plugin_count="${#names[@]}"
sources=()
targets=()
for name in "${names[@]}"; do
  sources+=("$repo_root/plugins/$name")
  targets+=("$plugins_dir/$name")
done
if [[ "$with_rules" == true ]]; then
  for name in worker-swarm-routing.md no-custom-agents.md worker-delegation-hygiene.md; do
    names+=("$name")
    sources+=("$repo_root/examples/rules/$name")
    targets+=("$rules_dir/$name")
  done
fi

check_parent_directory() {
  local parent="$1"
  while [[ ! -d "$parent" ]]; do
    if [[ -e "$parent" || -L "$parent" ]]; then
      printf 'Error: installation directory is blocked by %s\n' "$parent" >&2
      return 1
    fi
    parent="$(dirname -- "$parent")"
  done
  if [[ "$dry_run" == false && ( ! -w "$parent" || ! -x "$parent" ) ]]; then
    printf 'Error: installation directory is not writable: %s\n' "$parent" >&2
    return 1
  fi
}

matches_installation() {
  local source="$1" target="$2"
  if [[ "$target" -ef "$source" ]]; then
    return 0
  fi
  [[ "$copy_mode" == true && ! -L "$target" ]] || return 1
  if [[ -d "$source" ]]; then
    [[ -d "$target" ]] && diff -qr -- "$source" "$target" >/dev/null
  else
    [[ -f "$target" ]] && cmp -s -- "$source" "$target"
  fi
}

# Validate the whole batch before installing any plugin or rule.
pending=()
for i in "${!names[@]}"; do
  source="${sources[$i]}"
  target="${targets[$i]}"
  if [[ "$i" -lt "$plugin_count" && ! -d "$source" ]] || [[ "$i" -ge "$plugin_count" && ! -f "$source" ]]; then
    printf 'Error: installation source is missing: %s\n' "$source" >&2
    exit 1
  fi
  if [[ -e "$target" || -L "$target" ]]; then
    if matches_installation "$source" "$target"; then
      printf 'Already installed: %s\n' "$target"
    else
      printf 'Error: refusing to overwrite existing target: %s\nResolve it manually, then rerun install.\n' "$target" >&2
      exit 1
    fi
  else
    check_parent_directory "$(dirname -- "$target")"
    pending[$i]=1
  fi
done

for i in "${!pending[@]}"; do
  name="${names[$i]}"
  source="${sources[$i]}"
  target="${targets[$i]}"
  if [[ "$dry_run" == true ]]; then
    if [[ "$copy_mode" == true ]]; then
      printf 'Would copy %s to %s\n' "$source" "$target"
    else
      printf 'Would symlink %s to %s\n' "$source" "$target"
    fi
  elif [[ "$copy_mode" == true ]]; then
    mkdir -p -- "$(dirname -- "$target")"
    cp -R -- "$source" "$target"
    printf 'Copied %s to %s\n' "$name" "$target"
  else
    mkdir -p -- "$(dirname -- "$target")"
    ln -s -- "$source" "$target"
    printf 'Linked %s to %s\n' "$name" "$target"
  fi
done

if [[ "$dry_run" == true ]]; then
  echo 'Dry run complete; no files were changed.'
fi
echo 'Next: open Antigravity and enable the worker plugins and optional Workers Hub under Customizations → Installed.'
if [[ "$with_rules" == false ]]; then
  echo 'Rerun with --with-rules for the /teamwork override and 1x routing protection.'
fi
echo 'Run bash scripts/doctor.sh, then bash scripts/doctor.sh --smoke.'

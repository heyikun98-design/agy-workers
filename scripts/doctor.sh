#!/usr/bin/env bash
set -euo pipefail

plugins_dir="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
failed=0
cli_available=0

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    echo 'FAIL Node.js: not found. Install Node.js 20 or later.'
    failed=1
    return
  fi
  local version major
  version="$(node --version 2>/dev/null || true)"
  if [[ "$version" =~ ^v([0-9]+)\. ]]; then
    major="${BASH_REMATCH[1]}"
    if (( major >= 20 )); then
      printf 'OK   Node.js: %s\n' "$version"
    else
      printf 'FAIL Node.js: %s found; upgrade to version 20 or later.\n' "$version"
      failed=1
    fi
  else
    printf 'FAIL Node.js: could not parse version (%s). Reinstall Node.js 20 or later.\n' "${version:-unknown}"
    failed=1
  fi
}

check_cli() {
  local label="$1" override="$2" setting found=""
  if [[ "$label" == codex ]]; then setting=CODEX_BIN; else setting=DSH_BIN; fi
  if [[ -n "$override" ]]; then
    if [[ -x "$override" && ! -d "$override" ]]; then
      found="$override"
    elif command -v "$override" >/dev/null 2>&1; then
      found="$(command -v "$override")"
    fi
    if [[ -n "$found" && -x "$found" && ! -d "$found" ]]; then
      printf 'OK   %s: %s (override)\n' "$label" "$found"
      cli_available=1
    else
      printf 'WARN %s: %s does not resolve to an executable; correct the override or unset it.\n' "$label" "$override"
    fi
  elif command -v "$label" >/dev/null 2>&1; then
    found="$(command -v "$label")"
    if [[ -x "$found" && ! -d "$found" ]]; then
      printf 'OK   %s: %s\n' "$label" "$found"
      cli_available=1
    else
      printf 'WARN %s: command did not resolve to an executable; install it or set %s.\n' "$label" "$setting"
    fi
  else
    printf 'WARN %s: not found; install it or set %s to its executable path.\n' "$label" "$setting"
  fi
}

check_node
if [[ "$(uname -s)" == Darwin && -x /usr/bin/sandbox-exec ]]; then
  if /usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true >/dev/null 2>&1; then
    echo 'OK   macOS Seatbelt: sandbox-exec can start a sandbox.'
  else
    echo 'WARN macOS Seatbelt: sandbox-exec could not start; nested sandboxes may block Codex workers (exit 71).'
  fi
fi
if command -v git >/dev/null 2>&1; then
  printf 'OK   Git: %s\n' "$(git --version)"
else
  echo 'FAIL Git: not found. Install Git and retry.'
  failed=1
fi

for name in codex-worker dsh-worker; do
  target="$plugins_dir/$name"
  expected="$repo_root/plugins/$name"
  if [[ -d "$target" ]]; then
    resolved="$(cd -- "$target" && pwd -P)"
    if [[ "$resolved" == "$expected" ]]; then
      printf 'OK   Plugin %s: installed from this checkout\n' "$name"
    else
      printf 'OK   Plugin %s: installed at %s\n' "$name" "$target"
    fi
  else
    printf 'FAIL Plugin %s: missing at %s; run scripts/install.sh.\n' "$name" "$target"
    failed=1
  fi
done

check_cli codex "${CODEX_BIN:-}"
check_cli dsh "${DSH_BIN:-}"
echo 'INFO CLI check verifies executability only; login/API credential validity is not checked.'
if (( ! cli_available )); then
  echo 'FAIL No executable Codex or dsh CLI found. Install one or set CODEX_BIN/DSH_BIN.'
  failed=1
fi

shopt -s nullglob
profile_files=("$HOME"/.codex/*.config.toml)
if (( ${#profile_files[@]} )); then
  printf 'INFO Optional Codex profiles: %s found under ~/.codex\n' "${#profile_files[@]}"
else
  echo 'INFO Optional Codex profiles: none under ~/.codex (default Codex config can be used).'
fi

if (( failed )); then
  echo 'Doctor found required setup issues; apply the suggested fixes and rerun.' >&2
  exit 1
fi
echo 'Doctor passed: Node.js, Git, both plugins, and at least one CLI are ready.'

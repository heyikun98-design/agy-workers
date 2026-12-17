#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: doctor.sh [--smoke] [--no-update-check] [--engine auto|codex|dsh|all]

Check installation and CLI availability. With --smoke, send a read-only
request through the installed dispatcher for each selected engine.
The default engine selection (auto) runs every available engine.
Select codex or dsh to require one engine, or all to require both.
Use --no-update-check to skip the optional update reminder.
HELP
}

no_update_check=false
smoke=false
engine=auto
while (( $# )); do
  case "$1" in
    --smoke) smoke=true ;;
    --no-update-check) no_update_check=true ;;
    --engine)
      case "${2:-}" in
        auto|codex|dsh|all) engine="$2"; shift ;;
        *) echo 'Error: --engine requires auto, codex, dsh, or all.' >&2; usage >&2; exit 2 ;;
      esac ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

plugins_dir="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
rules_dir="${AGY_RULES_DIR:-$HOME/.gemini/config/rules}"
config_file="${AGY_CONFIG_FILE:-$HOME/.gemini/config/config.json}"
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
failed=0
node_available=false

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
      node_available=true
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
  local label="$1" setting="$2" override="$3" bundled="$4" found note=''
  found_cli=''
  if [[ -n "$override" && -x "$override" && ! -d "$override" ]]; then
    found="$override"
  else
    found="$(command -v "${override:-$label}" || true)"
  fi
  if [[ -z "$override" && ( ! -x "$found" || -d "$found" ) ]]; then
    found="$bundled"
  fi
  if [[ -n "$found" && -x "$found" && ! -d "$found" ]]; then
    [[ "$found" == /* ]] || found="$PWD/$found"
    if [[ -n "$override" ]]; then note=' (override)'; fi
    printf 'OK   %s: %s%s\n' "$label" "$found" "$note"
    found_cli="$found"
  elif [[ -n "$override" ]]; then
    printf 'WARN %s: %s does not resolve to an executable; correct %s or unset it.\n' "$label" "$override" "$setting"
  else
    printf 'WARN %s: not found; install it or set %s to its executable path.\n' "$label" "$setting"
  fi
}

check_plugin_config() {
  if [[ ! -e "$config_file" ]]; then
    printf 'WARN Antigravity config: missing at %s; enable both plugins under Customizations → Installed.\n' "$config_file"
  elif [[ "$node_available" == true ]] && ! node - "$config_file" <<'NODE'
const { readFileSync } = require('node:fs');
try {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  for (const name of ['codex-worker', 'dsh-worker']) {
    if (config?.plugins?.[name]?.enabled === true) {
      console.log(`OK   Antigravity plugin ${name}: enabled`);
    } else {
      console.log(`WARN Antigravity plugin ${name}: enable it under Customizations → Installed.`);
    }
  }
} catch {
  process.exitCode = 1;
}
NODE
  then
    printf 'WARN Antigravity config: could not read JSON at %s; check Customizations → Installed.\n' "$config_file"
  fi
}

check_updates() {
  # Optional advice must never affect the doctor's result.
  [[ "$no_update_check" == false && "$node_available" == true ]] || return 0
  local name installed_dir='' result
  for name in codex-worker dsh-worker workers-hub; do
    if [[ -d "$plugins_dir/$name" ]]; then
      installed_dir="$plugins_dir/$name"
      break
    fi
  done
  [[ -n "$installed_dir" ]] || return 0
  result="$(node "$repo_root/plugins/codex-worker/lib/update-check.mjs" --plugin-root "$installed_dir" --json --timeout 2000 2>/dev/null)" || return 0
  node - "$result" 2>/dev/null <<'NODE' || true
try {
  const result = JSON.parse(process.argv[2]);
  if (result?.available === true) {
    const beta = /^\d+\.\d+\.\d+-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*$/.test(String(result.latestVersion)) ? ' (beta, optional)' : '';
    console.log(`INFO Update: agy-workers v${result.latestVersion}${beta} is available (installed v${result.currentVersion}). Run: ${result.updateCommand} (${result.releaseUrl})`);
  }
} catch { /* No reminder on missing or invalid output. */ }
NODE
}

check_rules() {
  local name
  if [[ -f "$rules_dir/worker-swarm-routing.md" ]]; then
    echo 'OK   Rule worker-swarm-routing.md: installed'
  else
    echo 'WARN Rule worker-swarm-routing.md: missing; run bash scripts/install.sh --with-rules to keep /teamwork routed to worker plugins instead of native Swarm.'
  fi
  for name in no-custom-agents.md worker-delegation-hygiene.md; do
    if [[ -f "$rules_dir/$name" ]]; then
      printf 'OK   Rule %s: installed\n' "$name"
    else
      printf 'INFO Rule %s: optional rule missing\n' "$name"
    fi
  done
}

run_smoke() (
  local name="$1" dispatcher="$plugins_dir/$1-worker/bin/$1-dispatch.mjs"
  local smoke_dir result=0 detail
  local prompt='This is a read-only worker smoke test. Do not use tools, inspect or change files, or run commands. Reply with exactly one YAML line, without code fences: status: PASS'
  if [[ ! -f "$dispatcher" ]]; then
    printf 'FAIL Smoke %s: installed dispatcher missing at %s. Reinstall the plugin.\n' "$name" "$dispatcher" >&2
    return 1
  fi
  if ! smoke_dir="$(mktemp -d "${TMPDIR:-/tmp}/agy-doctor.XXXXXXXX")"; then
    printf 'FAIL Smoke %s: could not create a temporary directory.\n' "$name" >&2
    return 1
  fi
  trap 'rm -rf -- "$smoke_dir"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir -- "$smoke_dir/workspace" || return 1
  export TMPDIR="$smoke_dir"
  # Keep dispatcher receipts out of the user's worker history while using their CLI authentication.
  export CODEX_STATE_FILE="$smoke_dir/codex-state.json" DSH_STATE_FILE="$smoke_dir/dsh-state.json"
  export CODEX_BIN="$codex_bin" DSH_BIN="$dsh_bin"
  local -a mode_args
  if [[ "$name" == codex ]]; then
    mode_args=(--profile default --sandbox read-only --skip-git-repo-check)
  else
    mode_args=(--mode read-only)
  fi
  node "$dispatcher" single --cwd "$smoke_dir/workspace" --timeout 60 "${mode_args[@]}" - \
    >"$smoke_dir/stdout" 2>"$smoke_dir/stderr" <<<"$prompt" || result=$?

  if (( result == 71 )) || grep -Eqi 'sandbox_apply.*Operation not permitted|nested macOS Seatbelt' "$smoke_dir/stderr"; then
    detail='macOS Seatbelt blocked the read-only sandbox (exit 71). Rerun from a terminal outside the outer sandbox.'
  elif grep -Eqi '^[[:space:]]*status[[:space:]]*:[[:space:]]*BLOCKED([^[:alnum:]_]|$)' "$smoke_dir/stdout"; then
    detail='worker reported BLOCKED. Check the CLI login, quota, and sandbox.'
  elif (( result == 124 )); then
    detail='worker timed out after 60 seconds. Check the provider connection and retry.'
  elif (( result != 0 )); then
    if grep -Eqi 'quota|rate[ -]limit|too many requests|(^|[^0-9])429([^0-9]|$)' "$smoke_dir/stderr"; then
      detail="provider quota or rate limit reached (exit $result). Check the account quota and retry."
    elif grep -Eqi 'authenticat|authoriz|credential|log[ -]?in|sign[ -]?in|api[ _-]?key|(^|[^0-9])(401|403)([^0-9]|$)' "$smoke_dir/stderr"; then
      detail="authentication failed (exit $result). Check the CLI login or API credentials."
    else
      detail="dispatcher exited $result. Check the CLI login, provider quota, and connectivity."
    fi
  elif ! grep -Eq '^[[:space:]]*status[[:space:]]*:[[:space:]]*PASS[[:space:]]*$' "$smoke_dir/stdout"; then
    detail='worker did not return the required YAML receipt (status: PASS).'
  elif [[ -n "$(ls -A -- "$smoke_dir/workspace")" ]]; then
    detail='worker changed the smoke workspace during a read-only run.'
  else
    printf 'OK   Smoke %s: status: PASS\n' "$name"
    return 0
  fi
  printf 'FAIL Smoke %s: %s\n' "$name" "$detail" >&2
  return 1
)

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

for name in codex-worker dsh-worker workers-hub; do
  target="$plugins_dir/$name"
  expected="$repo_root/plugins/$name"
  if [[ -d "$target" ]]; then
    resolved="$(cd -- "$target" && pwd -P)"
    if [[ "$resolved" == "$expected" ]]; then
      printf 'OK   Plugin %s: installed from this checkout\n' "$name"
    else
      printf 'OK   Plugin %s: installed at %s\n' "$name" "$target"
    fi
  elif [[ "$name" == workers-hub ]]; then
    printf 'WARN Plugin %s: optional plugin missing at %s. To install it, run scripts/install.sh.\n' "$name" "$target"
  else
    printf 'FAIL Plugin %s: missing at %s; run scripts/install.sh.\n' "$name" "$target"
    failed=1
  fi
done

check_updates
check_plugin_config
check_rules
check_cli codex CODEX_BIN "${CODEX_BIN:-}" '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
codex_bin="$found_cli"
check_cli dsh DSH_BIN "${DSH_BIN:-}" '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
dsh_bin="$found_cli"
if [[ "$smoke" == false ]]; then
  echo 'INFO CLI availability checks executability. Use --smoke to verify a live response.'
fi
if [[ -z "$codex_bin" && -z "$dsh_bin" ]]; then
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

if [[ "$smoke" == true ]]; then
  if [[ ( "$engine" == codex || "$engine" == all ) && -z "$codex_bin" ]]; then
    echo 'FAIL Smoke codex: requested CLI is unavailable.' >&2
    failed=1
  fi
  if [[ ( "$engine" == dsh || "$engine" == all ) && -z "$dsh_bin" ]]; then
    echo 'FAIL Smoke dsh: requested CLI is unavailable.' >&2
    failed=1
  fi
  if (( failed )); then exit 1; fi

  if [[ "$engine" != dsh && -n "$codex_bin" ]]; then
    run_smoke codex || failed=1
  fi
  if [[ "$engine" != codex && -n "$dsh_bin" ]]; then
    run_smoke dsh || failed=1
  fi
  if (( failed )); then exit 1; fi
  echo 'Read-only smoke passed for all selected engines.'
else
  echo 'Doctor passed: Node.js, Git, both worker plugins, and at least one CLI are ready.'
fi

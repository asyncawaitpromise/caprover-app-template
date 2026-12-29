#!/usr/bin/env bash
# Sourced by the scripts that call the caprover CLI.
#
# An expired CLI session makes the caprover CLI fall back to an interactive
# password prompt instead of failing, which hangs forever without a TTY.
# These wrappers close stdin and enforce a timeout so that case fails fast.

CAPROVER_LIST_TIMEOUT_SECONDS=15
CAPROVER_API_TIMEOUT_SECONDS=30

# macOS has no `timeout`; Homebrew coreutils installs it as `gtimeout`.
CAPROVER_TIMEOUT_COMMAND="$(command -v timeout || command -v gtimeout || true)"
if [[ -z "$CAPROVER_TIMEOUT_COMMAND" ]]; then
  echo "Error: 'timeout' not found. On macOS run: brew install coreutils" >&2
  exit 1
fi

print_session_expired_hint() {
  echo "Error: caprover CLI call failed — your CapRover CLI session may have expired." >&2
  echo "       Try: caprover login" >&2
}

run_caprover_with_timeout() {
  "$CAPROVER_TIMEOUT_COMMAND" "$1" caprover "${@:2}" < /dev/null
}

caprover_list() {
  run_caprover_with_timeout "$CAPROVER_LIST_TIMEOUT_SECONDS" ls || {
    print_session_expired_hint
    return 1
  }
}

# The CLI exits 0 even when it dies at the password prompt, so only its success
# message counts.
caprover_api() {
  local output exit_code=0
  output="$(run_caprover_with_timeout "$CAPROVER_API_TIMEOUT_SECONDS" api "$@" 2>&1)" || exit_code=$?

  if [[ "$exit_code" -eq 0 && "$output" == *"API call completed successfully"* ]]; then
    printf '%s\n' "$output"
    return 0
  fi
  printf '%s\n' "$output" | grep -vE '^[[:space:]]+at ' >&2 || true
  print_session_expired_hint
  return 1
}

# `caprover ls` only reads the local config, so make one real call to find out
# whether the stored token still works before doing anything with it.
require_caprover_session() {
  caprover_api --caproverName "$1" --method GET --path /user/system/info --data '{}' --output false >/dev/null || exit 1
}

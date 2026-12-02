#!/usr/bin/env bash
# Copy canonical shared types to all sub-projects.
# Called by `make build` and `make sync-types`.
# Only copies when content differs, to avoid unnecessary timestamp changes
# that would trigger redundant incremental builds.
#
# With --check (scripts/check-stream-event-sync.sh) nothing is copied: every
# copy is compared with its source and any drift fails, so the list below is
# the only list of shared copies.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

CHECK=0
if [ "${1:-}" = "--check" ]; then
  CHECK=1
fi
FAIL=0

# Copy file only if content differs (or, with --check, report the drift)
sync_file() {
  local src="$1" target="$2"
  if [ "$CHECK" -eq 1 ]; then
    if [ ! -f "$target" ]; then
      echo "MISSING: $target"
      echo "  Run 'make sync-types' to generate it."
      FAIL=1
    elif ! cmp -s "$src" "$target"; then
      echo "OUT OF SYNC: $target"
      diff "$src" "$target" || true
      FAIL=1
    fi
  elif [ ! -f "$target" ] || ! cmp -s "$src" "$target"; then
    cp "$src" "$target"
  fi
}

# --- StreamEvent types (3 targets) ---
SRC_SE="$ROOT/shared/stream-event.ts"
for target in \
  "$ROOT/container/agent-runner/src/stream-event.types.ts" \
  "$ROOT/src/stream-event.types.ts" \
  "$ROOT/web/src/stream-event.types.ts" \
; do
  sync_file "$SRC_SE" "$target"
done

# --- Image detector (2 targets: backend + agent-runner; not needed by web) ---
SRC_ID="$ROOT/shared/image-detector.ts"
for target in \
  "$ROOT/src/image-detector.ts" \
  "$ROOT/container/agent-runner/src/image-detector.ts" \
; do
  sync_file "$SRC_ID" "$target"
done

# --- Channel prefixes (2 targets: backend + agent-runner; not needed by web) ---
SRC_CP="$ROOT/shared/channel-prefixes.ts"
for target in \
  "$ROOT/src/channel-prefixes.ts" \
  "$ROOT/container/agent-runner/src/channel-prefixes.ts" \
; do
  sync_file "$SRC_CP" "$target"
done

# --- Claude environment HappyClaw owns (backend strip + Runner pin) ---
SRC_PE="$ROOT/shared/claude-provider-env.ts"
for target in \
  "$ROOT/src/claude-provider-env.ts" \
  "$ROOT/container/agent-runner/src/claude-provider-env.ts" \
; do
  sync_file "$SRC_PE" "$target"
done

# --- Reply step list + reasoning text helpers (2 targets each: backend + web) ---
# The backend records a settled turn's ordered steps with the very reducer the
# Web renders live, so the two cannot drift. Not needed by the agent-runner.
for name in thinking-text stream-steps; do
  sync_file "$ROOT/shared/$name.ts" "$ROOT/src/$name.ts"
  sync_file "$ROOT/shared/$name.ts" "$ROOT/web/src/lib/$name.ts"
done

# --- Session list order (backend + web): Web lists and IM /list agree ---
sync_file "$ROOT/shared/session-order.ts" "$ROOT/src/session-order.ts"
sync_file "$ROOT/shared/session-order.ts" "$ROOT/web/src/lib/session-order.ts"

# --- Model connection presets, model lists and upstream errors (backend + web) ---
# The server validates and tests connections with the same rules the Web uses
# to guide the user through adding one.
sync_file "$ROOT/shared/model-providers.ts" "$ROOT/src/model-providers.ts"
sync_file "$ROOT/shared/model-providers.ts" "$ROOT/web/src/lib/model-providers.ts"

# --- Automations: validation, labels and the per-run context (all three) ---
sync_file "$ROOT/shared/automation.ts" "$ROOT/src/automation.ts"
sync_file "$ROOT/shared/automation.ts" "$ROOT/web/src/lib/automation.ts"
sync_file "$ROOT/shared/automation.ts" "$ROOT/container/agent-runner/src/automation.ts"

# --- Workspace root problems: the server's checks and the Web's words ---
sync_file "$ROOT/shared/workspace-root-problems.ts" "$ROOT/src/workspace-root-problems.ts"
sync_file "$ROOT/shared/workspace-root-problems.ts" "$ROOT/web/src/lib/workspace-root-problems.ts"

# --- Office preview: the extensions the server converts and the Web offers ---
sync_file "$ROOT/shared/office-extensions.ts" "$ROOT/src/office-extensions.ts"
sync_file "$ROOT/shared/office-extensions.ts" "$ROOT/web/src/lib/office-extensions.ts"

# --- Team mode shapes (3 targets: backend, web and agent-runner) ---
for target in \
  "$ROOT/src/work-items.ts" \
  "$ROOT/web/src/work-items.ts" \
  "$ROOT/container/agent-runner/src/work-items.ts" \
; do
  sync_file "$ROOT/shared/work-items.ts" "$target"
done

if [ "$CHECK" -eq 1 ]; then
  if [ "$FAIL" -eq 0 ]; then
    echo "All shared type copies are in sync."
  else
    echo ""
    echo "Fix: run 'make sync-types' to re-sync from shared/"
    exit 1
  fi
fi

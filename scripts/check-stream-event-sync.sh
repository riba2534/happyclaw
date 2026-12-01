#!/usr/bin/env bash
# Verify that all shared type copies are in sync with the canonical sources.
# Returns non-zero if any copy diverges. The list of copies lives in
# sync-stream-event.sh, which compares instead of copying with --check.

set -euo pipefail

exec "$(dirname "$0")/sync-stream-event.sh" --check

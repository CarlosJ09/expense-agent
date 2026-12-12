#!/usr/bin/env bash
# Unattended daily sync, meant to be run by cron. See README > Scheduling.
#  - flock: if a previous sync is still running, skip instead of overlapping.
#  - --unattended: nobody can answer questions, so every approval is denied.
#  - --notify: the summary goes to Telegram.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data
{
  echo "=== $(date -Iseconds)"
  flock --nonblock data/sync.lock pnpm --silent agent sync --unattended --notify
} >>data/sync.log 2>&1

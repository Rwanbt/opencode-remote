#!/usr/bin/env bash
# Host-runnable crypto/migration tests for TaskWatch credential storage (no Android device).
set -euo pipefail
cd "$(dirname "$0")"
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
javac --release 11 -encoding UTF-8 -Xlint:all,-options -Werror \
    src/ai/opencode/remote/rune/dev/TaskWatchCrypto.java \
    src/ai/opencode/remote/rune/dev/TaskWatchVault.java \
    test/ai/opencode/remote/rune/dev/TaskWatchVaultTest.java \
    -d "$OUT"
java -cp "$OUT" ai.opencode.remote.rune.dev.TaskWatchVaultTest

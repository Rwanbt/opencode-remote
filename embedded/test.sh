#!/usr/bin/env bash
# Host-runnable crypto/migration tests for TaskWatch credential storage (no Android device).
set -euo pipefail
cd "$(dirname "$0")"
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
javac --release 11 -encoding UTF-8 -Xlint:all,-options -Werror \
    src/opencode/rune/remote/TaskWatchCrypto.java \
    src/opencode/rune/remote/TaskWatchVault.java \
    test/opencode/rune/remote/TaskWatchVaultTest.java \
    -d "$OUT"
java -cp "$OUT" opencode.rune.remote.TaskWatchVaultTest

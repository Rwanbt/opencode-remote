#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
dir=../builds/rune-dev
mkdir -p "$dir"
cd "$dir"
sha=3a15010f9942bb20fc679be88e30355b1a8ae1a6d5327b813ae515ce670f5ee9
if [[ ! -f rune.zip ]]; then
    gh api repos/anomalyco/opencode-rune/actions/artifacts/16672231250/zip > rune.zip.part
    echo "$sha  rune.zip.part" | sha256sum -c -
    mv rune.zip.part rune.zip
fi
echo "$sha  rune.zip" | sha256sum -c -
if [[ ! -d web ]]; then
    temp=$(mktemp -d ./web.XXXXXX)
    trap 'rm -rf "$temp"' EXIT
    unzip -q rune.zip -d "$temp" -x '*.br'
    mv "$temp" web
fi
python3 - <<'PY'
from pathlib import Path
from zipfile import ZipFile
with ZipFile('rune.zip') as archive:
    expected = {p for p in archive.namelist() if not p.endswith(('/', '.br'))}
    root = Path('web')
    if expected != {str(p.relative_to(root)) for p in root.rglob('*') if p.is_file()}:
        raise SystemExit('Unexpected web asset inventory')
    for p in expected:
        if (root / p).read_bytes() != archive.read(p):
            raise SystemExit('Asset mismatch: ' + p)
    print(f'{len(expected)} Rune Web assets verified')
PY
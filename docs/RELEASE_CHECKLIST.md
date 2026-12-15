# Release checklist and report

Copy this template for each release candidate (`vX.Y.Z-rc.N`) and production release (`vX.Y.Z`). Complete every field; write **N/A** with a reason where a field does not apply. Keep it consistent with [docs/PRODUCTION_PLAN.md](PRODUCTION_PLAN.md); the plan remains the source of truth for gates, devices and matrix cases.

> **Public evidence rule:** do not include tokens, passwords, pairing secrets, signing keys or private conversation content in this checklist, screenshots, logs or linked artifacts. Store only the minimum redacted evidence needed to reproduce a result.

## 1. Release identity

- Release type: `release candidate` / `production`
- Version name / version code:
- Git tag (annotated, production only):
- Branch commit on `dev`:
- Release PR on `main` (production):
- Related PRs / commits:
- Build command and `RELEASE` flag:
- Build date and host:

## 2. Artifact and signing

- Signed APK path (normal signed build):
- APK SHA-256:
- Signature / certificate fingerprint:
- Application ID and install step:
- Version code greater than previous release: yes / no
- Non-debuggable release build verified: yes / no
- Release manifest URL (`app-version.json`):
- Rollback APK path and SHA-256:
- Previous APK and manifest still available: yes / no

## 3. Test run metadata

- Test date(s):
- Testers:
- Build tested (commit + SHA-256):
- Devices:
  - Xiaomi Mi 10 Pro — Android version, WebView version, renderer:
  - Xiaomi 14 Ultra — Android version, WebView version, renderer:
  - Layout/tablet device or emulator — model, Android version, WebView version:
- Normal signed artifact reinstalled and SHA-256 verified before sign-off: yes / no

## 4. Automated checks

Record the command, commit and real result for each check. Do not mark a check passed from an earlier commit.

| Check | Command / location | Commit | Result | Evidence |
| --- | --- | --- | --- | --- |
| Public tests (web, bridge, companion) and embedded credential tests | `bun test`, `embedded/test.sh` | | | |
| Private/plugin test suites | plugin repositories | | | |
| Shell syntax and whitespace checks | | | | |
| Rune patches apply/reverse cleanly | `rune-mobile.patch`, `rune-engine.patch` | | | |
| Rune image-retry test | `cargo test --locked -p session-view --lib reconnect_tests` | | | |
| Optimized WebAssembly + APK verification | `embedded/verify.sh` | | | |
| Release build check | `RELEASE=1`, production key, manifest URL | | | |
| Dependency and secret checks | | | | |

## 5. Functional acceptance matrix

Matrix cases A–F are defined in [section 4 of the production plan](PRODUCTION_PLAN.md#4-device-acceptance-matrix). Mark each case **Pass**, **Fail**, **Blocked** or **N/A** on both phones unless the case names one device.

- Total cases:
- Passed:
- Failed:
- Blocked:
- Waived (list each with owner approval):
- Evidence links (redacted, per section/device):

| Section | Mi 10 Pro | Xiaomi 14 Ultra | Extra layout device | Notes / evidence |
| --- | --- | --- | --- | --- |
| A. Pairing, login and transport | | | | |
| B. Conversation and composer | | | | |
| C. Images, files and reconnect | | | | |
| D. Plugin sync and browser preview | | | | |
| E. Notifications, updates, lifecycle | | | | |
| F. Visual and accessibility | | | | |

## 6. Image reconnect results

At least **3 consecutive offline/online cycles per phone** are required with zero stuck images, including the historical blank-gallery case. Closing/reopening or tapping a failed image does not count as automatic recovery.

| Phone | Cycle | Images expected | Failed | Recovered | Reconnect time | Stuck / required tap or restart | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Mi 10 Pro | 1 | | | | | | |
| Mi 10 Pro | 2 | | | | | | |
| Mi 10 Pro | 3 | | | | | | |
| Xiaomi 14 Ultra | 1 | | | | | | |
| Xiaomi 14 Ultra | 2 | | | | | | |
| Xiaomi 14 Ultra | 3 | | | | | | |

- Background/foreground offline case:
- Cold start offline then reconnect:
- Server restart / route change mid-load:
- Total stuck images:
- Historical blank-gallery case explained and regression-tested: yes / no (link):

## 7. Performance gates

Measure release-like builds with identical content, using SurfaceFlinger/gfx metrics. Record the threshold in the header and actual before/after values; do not claim 120 Hz from a 60 Hz cap.

| Scenario | Mi 10 Pro threshold (90 Hz) | Mi 10 Pro before | Mi 10 Pro after | 14 Ultra threshold (120 Hz) | 14 Ultra before | 14 Ultra after |
| --- | --- | --- | --- | --- | --- | --- |
| Long text, steady scroll | Median ≥ 85 fps; missed ≤ 10% | | | Median ≥ 117 fps; missed ≤ 3% | | |
| Mixed text and images | Same gate | | | Same gate | | |
| Image-heavy gallery grid | Same gate; no collapse | | | Same gate | | |
| First scrolls after fresh launch | Report separately; target ≥ 75 fps | | | Report separately; target ≥ 110 fps | | |

- Thresholds confirmed by product owner before freeze: yes / no (date):
- Renderer selection verified (CPU-canvas on Adreno 6xx, WebGPU on recent GPU, fallback on next start): yes / no
- Scroll during keyboard, streaming, reconnect and model dialogs checked:
- 5-minute scroll thermal/battery check:
- Performance reviewer and result:
- Waivers (each requires written owner acceptance and release-note entry):

## 8. Release reviews

### Security and privacy review

- Reviewer and date:
- Result:
- No secrets in public tree or APK: yes / no
- HTTPS-only transport and no plaintext fallback: yes / no
- Origin-checked native bridge, no unintended JavaScript interface: yes / no
- Safe plugin allowlist/path handling and consent privileges disclosure: yes / no
- Encrypted token at rest, absent from logs/crash/backup: yes / no
- Signed, non-debuggable release: yes / no
- Notes / evidence links:

### UX and design review

- Reviewer and date:
- Result:
- Screenshot set captured and compared with official OpenCode Rune (conversation, composer with keyboard, model picker, Manage models, Connect a provider, plugin consent, browser preview, settings/notifications):
- Touch targets, text wrapping, chevrons, empty/error/loading states: yes / no
- Light/dark themes, landscape, tablet window, large font scaling: yes / no
- Notes / evidence links:

### Documentation and release review

- Reviewer and date:
- Result:
- README and release notes updated (supported phones, known limitations, version, SHA-256, update URL, rollback APK): yes / no
- Companion version compatibility and plugin digests verified: yes / no
- Migration from `ai.opencode.remote` documented (uninstall/install step and login users must repeat): yes / no
- Notes / evidence links:

## 9. Known limitations and waivers

- Known limitations:
- Approved waivers (each with owner, date, rationale and release-note reference):
  - STT/TTS via external plugin — owner waiver 2026-12-15, not a core release blocker; to be documented in release notes.
  - Refresh/performance optimization — owner waiver 2026-12-15, measured FPS/raster figures to be listed as known limitations; #7 remains post-release work.
- Blocking issues check (any unresolved critical crash, security defect, token leak, plugin consent bypass, stuck image requiring manual action, or missed performance gate without explicit owner waiver blocks the release): clear / blocked

## 10. Product owner manual validation and sign-off

Automated tests do not replace this manual gate. The product owner validates the candidate on the phones and signs off below.

- Product owner name:
- Validation date:
- Devices validated:
- Manual checks performed and result:
- Approval comment / signature:
- Release decision: approved / rejected

## 11. Post-release actions (production only)

- Release PR merged and `main` tagged:
- Signed APK published at manifest URL:
- PC companion reports new version and existing clients show update banner:
- Migration from `ai.opencode.remote` completed only after owner approval:
- Post-release smoke test on both phones:
- Release SHA-256 recorded in tracking issue:

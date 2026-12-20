# Production readiness plan — Android Remote

Status: **0.1.2 production release** (2026-12-20). See the [0.1.2 release report](RELEASES/v0.1.2.md), the [0.1.1 release report](RELEASES/v0.1.1.md) and the [0.1.0 release report](RELEASES/v0.1.0.md).
Baseline: 2026-12-15. This plan covers the Android client in this repository, its PC companion and separately versioned UI plugins.

Owner release decisions (2026-12-15):
- The visible application name is **opencode rune remote**; the Android package is `opencode.rune.remote` (spaces are not permitted in Android package IDs).
- Production version: **0.1.0**, versionCode **1001**; production APK signs with a new production key and replaces older `ai.opencode.remote` clients by uninstall/install (login must be redone).
- Speech-to-text and text-to-speech belong to an external plugin and are **not release blockers** for the core Android client.
- Further refresh/performance optimization is **waived as a release blocker**; measured performance is recorded as a known limitation and remains tracked in #7 for post-release work.

## 1. Branch and release model

| Ref | Purpose | Rules |
| --- | --- | --- |
| `dev` | Integration branch and default branch | Feature, fix, performance and docs work targets `dev` through a pull request. Pull requests must be squash or rebase merged with linear history. |
| `main` | Production | Only a release pull request from `dev` (or an approved hotfix branch) may merge here. Each production release gets an annotated tag `vMAJOR.MINOR.PATCH`. |
| `feat/*`, `fix/*`, `perf/*`, `docs/*` | Short-lived work branches | Branch from `dev`, keep one concern per branch, delete after merge. |
| `hotfix/*` | Urgent production fix | Branch from `main`, open a pull request to `main`, then bring the fix back into `dev`. |

Both `dev` and `main` are protected against deletion, force pushes and non-linear history, and require a pull request and resolved review threads. The repository currently has one maintainer, so GitHub cannot enforce an independent approval. Production sign-off therefore requires the recorded human validation described in section 7.

`main` currently holds the pre-production bootstrap that predates this policy. It is not a production release. It will advance only when the release gates below pass.

## 2. Test environments and evidence

| Environment | Use |
| --- | --- |
| Xiaomi Mi 10 Pro — Android 13, Adreno 650, 90 Hz, current WebView | CPU-canvas renderer, lower-end performance gate, real touch gestures. |
| Xiaomi 14 Ultra — Android 17, Adreno 750, 120 Hz, current WebView | WebGPU renderer, high-refresh gate, modern Android lifecycle, QR and audio. |
| Android emulator or additional physical device — tablet/landscape | Layout, tablet and orientation checks. Performance is not judged on an emulator. |
| Linux build host with Android SDK 34 and Bun | Unit tests, APK build, verification, PC companion and plugin tests. |

Rules for every test run:

- Record date, APK version name and code, APK SHA-256, branch commit, phone model, Android version, WebView version and pass/fail.
- Use a normal signed build for acceptance tests. Diagnostic builds may collect evidence, but the normal build must be reinstalled and its SHA-256 verified before signing off.
- Keep screenshots or logs for failures and for each performance/reconnect result. Do not include tokens, passwords or private conversation content in public reports.
- A fix passes only after the original reproduction fails on the previous build and passes on the candidate, followed by a regression check of the affected area.

## 3. Automated baseline

Run on every pull request to `dev`, and again on the release pull request to `main`:

- [ ] Public repository tests: `bun test` (web, bridge, companion). Current baseline: 82 passing, plus `embedded/test.sh` 38 host credential-vault checks.
- [ ] Private/plugin repositories: all plugin tests must pass in their own repositories. The browser-preview plugin is approved separately from the Android APK.
- [ ] Shell syntax checks for build and verification scripts; reject whitespace errors in patches.
- [ ] Rune patches: `rune-mobile.patch` and `rune-engine.patch` must apply cleanly and reverse cleanly against the pinned revisions. Run the Rune image-retry test in the patched checkout.
- [ ] Optimized WebAssembly + APK build with `embedded/verify.sh`; artifacts must be signed and installable.
- [ ] Release build check: `RELEASE=1`, production key, release manifest URL, non-debuggable application, version code greater than the previous release, SHA-256 recorded.
- [ ] Dependency and secret checks before each release candidate.

Proposed automation: add a CI workflow limited to fast standalone checks first. Full native Rune builds are slow and need a prepared toolchain; run them on a release checklist or a self-hosted runner rather than pretending a lightweight CI job covers them.

Current recorded baseline (2026-12-15, `dev` `296f17f`): public `bun test` 82 passed / 0 failed / 501 assertions across 8 files; `embedded/test.sh` 38 checks; private browser-preview plugin repository `main` `80a4bff` runs `bun test server/tests` (17 passed / 0 failed). The required `fast-checks` CI job runs the Bun suites, shell syntax, embedded credential tests, whitespace checks and both Rune patch checks.

## 4. Device acceptance matrix

Mark each case **Pass**, **Fail**, **Blocked** or **Not applicable**, with evidence. Every case runs on both phones unless the case names one.

### A. Pairing, login and transport

- [ ] Fresh install: pair by QR to the PC companion over HTTPS; first session opens with the correct project and conversation.
- [ ] Reject invalid, expired and reused pairing links without crashing or writing credentials.
- [ ] Persistent login survives app restart and phone reboot; logout removes access and cannot reopen private sessions.
- [ ] Server switch between two paired servers keeps sessions separated and updates title, files and terminal views.
- [ ] Unreachable server or expired TLS shows a recoverable error; no endless spinner and no plaintext fallback.
- [ ] Token is encrypted at rest (Android Keystore AES-GCM for native task-watch credentials and the persistent WebView sign-in entry) and absent from logs, crash output and backup output. Source review and host tests pass; on-device verification remains required.

### B. Conversation and composer

- [ ] Open an existing conversation, switch conversations, send a prompt, stream long output and stop a running task. Reopening shows a consistent transcript.
- [ ] Attachments: image, document and large file with no app-imposed size limit; upload state, cancel/retry and removal behave correctly.
- [ ] Phone keyboard: Enter inserts a newline, the send button sends, the composer stays above the keyboard and the bottom `+ / @ !` bar is absent on phones.
- [ ] Long press selects text; the message menu opens from the chevron. Short messages such as a single character remain clear of the chevron after real finger use.
- [ ] Message pickers: search, effort and model selectors show all items, allow voluntary selection, and keyboard appearance matches the desktop-equivalent layout.
- [ ] Picker dialogs **Search models**, **Manage models** and **Connect a provider** open without the keyboard. Tapping their search fields opens it. Opening via the main menu and via Manage models both work.
- [ ] In **Manage models**, swiping from row text, row background or a switch scrolls freely in both directions. No swipe changes a switch state, including a quick swipe starting on a toggle. A deliberate tap on a row or switch toggles only that model.
- [ ] Failed prompt actions remain usable: retry, copy, edit or delete as offered by the UI; no silent failure.
- [ ] Permission requests render and resolve; the chat resumes after approve or deny.
- [ ] Desktop remains official and unmodified. PC-side additions stay in separate plugins and do not break when the desktop app updates.

### C. Images, files and reconnect reliability

This is a release blocker until repeated runs are clean, including the historical blank-gallery case.

- [ ] Open a conversation containing a reply image, a user attachment, a tool-result gallery and a Markdown image. Scroll through all of them online and confirm every picture renders.
- [ ] Offline first load: disable Wi-Fi, open or scroll to uncached images, confirm a recoverable state without crash. Re-enable Wi-Fi and do not tap. All failed images must reload automatically after reconnect.
- [ ] Repeat offline then online at least **3 consecutive cycles on each phone**, including the gallery that once remained blank. Record the number of images expected, failed and recovered, reconnect time and any image requiring a tap or restart.
- [ ] Background the app while offline, return after network restoration, and confirm images reload.
- [ ] Cold start while offline with saved conversation, then reconnect. Saved text and images recover without duplicate or missing content.
- [ ] Server restart or brief network route change mid-load recovers all images and does not poison the cache for the session.
- [ ] Tapping a failed image retries it, but success must not depend on tapping. Closing and reopening online is a fallback, not a pass.
- [ ] File browsing and Markdown previews open, refresh after reconnect and do not expose local files outside the session scope.

### D. Desktop plugin sync and browser preview

- [ ] PC companion lists only valid, loaded, trusted desktop UI plugins and never changes the official Rune installation.
- [ ] New or updated plugin shows the “Extensions du PC modifiées” banner; reloading lists the new digest.
- [ ] First load on Android shows the consent dialog with plugin name, source host and digest. Approve installs exactly the approved bundle and plugin works.
- [ ] Refusal keeps the plugin disabled. Re-enabling or changing its files requires fresh consent. Tampered or unallowlisted bundles are rejected.
- [ ] Verify the consent dialog shows manifest details and digest and explains that Rune manifests declare no per-plugin capability list, so the bundle runs precompiled with the shared plugin-host service privileges (sessions, server, files, terminal, network, audio, secrets).
- [ ] Browser preview plugin in its own repository: approved version opens, page title/address/proportions are correct, repeated captures remain visible, and errors recover without restarting the app.
- [ ] ~~Audio: with a real speech-to-text and text-to-speech plugin, microphone permission is requested, capture works, playback works, and changing audio output or backgrounding does not crash. Verify plugin audio APIs and Android bridge end to end.~~ **Waived by owner (2026-12-15)**: STT/TTS is provided by an external plugin and does not block the core release; keep as plugin integration work after release.

### E. Notifications, updates and Android lifecycle

- [ ] While a task runs and the app is backgrounded, a silent “Tâche en cours” notification appears only for that active task.
- [ ] On completion, interruption or error, a real alert appears with the correct outcome and session. Tapping it opens the right conversation.
- [ ] Close the app completely; the periodic check runs roughly every 15 minutes and reports a completed task without crashing.
- [ ] Deny notification permission and confirm the app remains functional.
- [ ] Pause/resume on Android 14+ and Android 17 does not crash. Network state permission and foreground-service handling are verified in the release manifest.
- [ ] “Mise à jour disponible” appears when the PC serves a newer signed version with a valid manifest URL, downloads and installs correctly, and does not appear when versions are equal or offline.
- [ ] Update/install preserves login or clearly requests re-pairing as designed. Uninstalling the old client and installing the production package is tested only at final release.

### F. Visual and accessibility review

- [ ] Dark theme matches OpenCode visually across session, pickers, dialogs, plugin consent, browser preview and notifications.
- [ ] Light theme, landscape orientation and a tablet-sized window have no clipped controls, inaccessible buttons or broken panels.
- [ ] Large system font/display scaling does not hide the composer, send button, picker rows or switch toggles.
- [ ] Touch targets for primary controls are at least 44 pt where practical; safe areas around notch/cutout and keyboard avoid hidden content.
- [ ] Capture a small screenshot set per release for visual diff: conversation, composer with keyboard, model picker, Manage models, Connect a provider, plugin consent, browser preview and settings/notifications.

## 5. Performance gates

The complaint that triggered this gate is scrolling that does not feel smooth at the panel's refresh rate. Performance is measured on release-like builds, with the same content for before/after comparisons, using SurfaceFlinger/gfx metrics on both phones. Do not claim 120 Hz from a 60 Hz cap.

Proposed acceptance thresholds, to be confirmed by the product owner before the release candidate is frozen. **Owner waiver (2026-12-15): refresh/performance optimization does not block this release; the figures below stay as targets and recorded known limitations.**

| Scenario | Mi 10 Pro (90 Hz) | Xiaomi 14 Ultra (120 Hz) |
| --- | --- | --- |
| Long text conversation, steady scroll | Median ≥ 85 fps; missed frames ≤ 10% | Median ≥ 117 fps; missed frames ≤ 3% |
| Mixed text and image conversation | Same gate | Same gate |
| Image-heavy gallery grid | Same gate; no collapse to low frame rate | Same gate |
| First scrolls after a fresh launch | Report separately; no long freeze; target ≥ 75 fps | Report separately; target ≥ 110 fps |

Required work before performance sign-off:

- [ ] ~~Close the gallery bottleneck on the Mi 10 Pro first. Last measured baseline on an earlier build: text about 66 fps, mixed 41–46 fps, gallery about 35 fps; this is below the 90 Hz gate. The SIMD change has not yet been shown to be an end-to-end win.~~ **Waived as a release blocker by owner (2026-12-15).** Latest measurements: static session ~52 → ~60 fps after raster optimizations (raster 10.18 → 7.63 ms/frame); follow-up stays tracked in #7.
- [ ] Remeasure both phones on the release candidate. Last known good 14 Ultra result was about 119 fps steady with 0.7% missed frames on an earlier WebGPU build, but it must be reconfirmed after current changes.
- [ ] Verify CPU-canvas selection on Adreno 6xx and WebGPU on the recent GPU; verify slow-scroll fallback switches to CPU on next start. Both paths are tested, not only the best one.
- [ ] Profile remaining CPU hotspots on a named-symbol build if targets are missed; keep fixes isolated and rerun identical content before/after.
- [ ] Confirm scrolling during keyboard open, while a response streams, after reconnect and in the model dialogs does not regress.
- [ ] Check thermal state and battery impact after a longer 5-minute scroll run; no severe throttling or abnormal heating.

## 6. Execution phases

### Phase 0 — Governance baseline (done)

- [x] Create protected `dev` integration branch and keep `main` for production.
- [x] Make `dev` the default branch; require pull requests, linear history, no force push or deletion.
- [x] Document branch model, test environments, acceptance matrix and release gates in this plan.

### Phase 1 — Make evidence repeatable

- [x] Add fast PR checks (unit tests, shell syntax, patch checks) and keep their statuses required by branch protection. (PR #10, #15; required context `fast-checks` on `dev` and `main`.)
- [x] Create a release checklist/report from this document with fields for build SHA-256, devices, WebView versions and evidence links. (PR #8.)
- [x] Re-run the standalone test suites and record the commit used. Confirm which tests belong to the private plugin repositories and how they are run before a release. (Recorded at `296f17f`: public `bun test` 82 pass, `embedded/test.sh` 38 checks; private browser-preview repo `80a4bff` runs `bun test server/tests`, 17 pass.)

### Phase 2 — Close functional blockers

- [x] Investigate the remaining untraced blank-gallery case from the offline test. Explain whether it is a layout, cached empty payload, page restore or request-state bug; add a regression test before closing. (PR #16 fixed the request-state bug: reconnect only cleared `Failed`, leaving in-flight `Loading`/`Fetching` stuck blank; both are now cleared and 3 native reconnect tests pass, 2 failing before the fix. On-device offline cycles remain required in Phase 3.)
- [ ] Execute all cases in section 4 on the latest accessible build, fixing failures through pull requests to `dev`. Do not mark a case passed from a debug/diagnostic build alone.
- [ ] Complete the untested real-plugin audio flow and the still-unverified notification, update, consent, security and layout cases listed above.
  - External STT/TTS audio flow: **waived by owner (2026-12-15)**, not a core release blocker.

Progress note (2026-12-15, `dev` `296f17f`): consent privilege disclosure (#9), native task-watch encryption (#11), persistent WebView sign-in encryption (#13), and the blank-gallery fix (#16) are merged. The section 4 device matrix was not executed during this update: the Mi 10 Pro was locked in Doze and the Xiaomi 14 Ultra was disconnected. Real-plugin audio, notification/update lifecycle, layout/theme and on-device security checks remain open, so Phase 2 is not closed.

### Phase 3 — Performance and reliability sign-off

- [x] Meet or explicitly waive every performance gate in section 5 with measurements on both phones. A waiver requires the product owner's written acceptance and must be listed in release notes. **Waived by the product owner on 2026-12-15 for this release; record the measured figures as known limitations and keep #7 open.**
- [ ] Complete at least three clean offline/online cycles per phone with zero stuck images, including the previously blank gallery. Any occurrence blocks the release candidate.
- [ ] Test a release build under poor network conditions, background/foreground transitions and after reboot.

Progress note (2026-12-15): the read-only CPU-canvas/gallery analysis is recorded on issue #7; no new device measurements were taken because the phones were unavailable. The performance gate and offline image cycles remain open; no release candidate is approved.

### Phase 4 — Release-candidate review

- [ ] Freeze `dev` at a release candidate tag (for example `vX.Y.Z-rc.1`). Only release-blocking fixes are accepted, each with a focused pull request and rerun of affected tests.
- [ ] **Code review:** review the complete `dev` → `main` diff or the release boundary against requirements, with special attention to WebView security, plugin consent, token storage, image reconnect logic, gesture handling and release scripts.
- [ ] **Security and privacy review:** verify no secrets in the public tree or APK, HTTPS-only transport, origin-checked native bridge, no unintended JavaScript interface, safe plugin allowlist/path handling, encrypted token, non-debuggable signed release.
- [ ] **UX and design review:** compare the screenshot set with official OpenCode Rune; check touch targets, text wrapping, chevrons, empty/error/loading states and accessibility/theme variants.
- [ ] **Performance review:** attach before/after SurfaceFlinger tables and the device matrix. No unmeasured claim of “120 Hz stable”.
- [ ] **Documentation/release review:** update README and release notes with supported phones/known limitations, version, SHA-256, update URL and rollback APK. Verify companion version compatibility and plugin digests.
- [ ] **Owner validation:** the product owner manually validates the candidate on the phones and signs off the checklist. Automated tests do not replace this manual gate.

### Phase 5 — Production release

- [ ] Create or unlock the production signing key; keep it outside the repository and backed up securely. Never commit the keystore or passwords.
- [ ] Build with `RELEASE=1`, explicit `VERSION_CODE` greater than the previous release and `VERSION_NAME`. Sign with the production key, verify the APK, record SHA-256 and test the exact signed artifact on both phones.
- [ ] Open a pull request from `dev` to `main` titled for the release, link the completed report, merge only after all gates pass, and tag the production commit.
- [ ] Publish the signed APK at the HTTPS URL in `app-version.json`; verify the PC companion reports the new version and existing clients see the update banner.
- [ ] Replace the old `ai.opencode.remote` install with the new production package only after owner approval. Because signatures differ, document the uninstall/install step and what login users must repeat.
- [ ] Keep the previous signed APK and manifest available for rollback. After release, smoke-test on both phones and record the release SHA-256 in the tracking issue.

## 7. Release report template

Every production release PR fills this in:

- Version and tag:
- APK SHA-256 and signed artifact path:
- Commit on `dev` and release PR on `main`:
- Test run date and testers:
- Devices and WebView versions:
- Automated tests: public unit tests, plugin tests, Rune patch test, build verification:
- Functional matrix: passed / failed / waived counts with links:
- Images: offline cycles completed, images recovered, stuck images:
- Performance tables: Mi 10 Pro and 14 Ultra, before/after:
- Security review: reviewer and result:
- UX/design review: reviewer and result:
- Known limitations and approved waivers:
- Rollback APK available:
- Product owner approval: name, date, signature/comment:

A release is blocked by any unresolved critical crash, security defect, token leak, plugin consent bypass, stuck image requiring manual interaction, or missed performance gate without an explicit owner waiver. Minor cosmetic issues may ship only if listed in release notes.

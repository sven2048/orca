# Mobile large attachment preview (#62173)

Base: fork `sven2048/orca` main `d07178b9ec6ea7ab3c5c0aba210b56949c93b85b`.
Branch: `sven2048/mobile-large-attachment-preview`.

## Change and scope

Chat's `use-mobile-file-tap-handlers` and work item's `openBotItemFile` both route stored
attachments to `MobileFilePreviewScreen` with `source: chatAttachment`, then
`MobileChatAttachmentRoute`. The current main still uses the shared range iterator's
default concurrency of one. Audio and video now request three ranges at a time, using
the existing snapshot-pinned ordered iterator. Images retain sequential reads. Errors
abort outstanding reads and dispose the partial Blob sink immediately.

No new host method, capability, stream, persistent cache, or native dependency is needed.
Each payload remains 262,143 bytes, within the existing remote reply budget. At most
786,429 raw bytes (1,048,572 Base64 characters) are prefetched per preview. The existing
whole-file Blob still retains up to the attachment cap, and Blob creation can temporarily
copy it. This does not make memory independent of file size.

Playback still starts after download. This avoids introducing an HTTP range bridge or
an AVAsset resource loader and preserves arbitrary MOV/MP4 index placement and seek.
The benchmark checks MP4 seek only; MOV playback is not newly claimed as tested.
Folder workspaces and execution-host routing retain their existing client selection.
There is no transport-specific retry: failure cancels the preview, and existing Retry
obtains a fresh reader/epoch/snapshot. Direct-to-Relay transitions are not silently replayed.

## Reproducible transport experiment

Date: 2026-12-10 Asia/Shanghai. Mac, Node 24.11.1, headless Chrome, viewport 390 × 844.
Generate a two-second synthetic H.264 MP4 with:

```sh
ORCA_BACKGROUND_LAUNCH=1 swift docs/bug-reproductions/mobile-attachment-synthetic-video.swift /tmp/orca-synthetic.mp4
ORCA_BACKGROUND_LAUNCH=1 pnpm exec tsx mobile/scripts/repro-attachment-prefetch.mts /tmp/orca-synthetic.mp4 '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
```

The runner adds a random MP4 `free` box to reach exactly 20 MiB; this measures transfer of
an incompressible payload, not decode complexity of a 20 MiB encoded movie. The same file
is used for both window sizes in each run. A single uncompressed loopback WebSocket
carries range replies and status probes every 200 ms. The browser uses the real mobile
capability/epoch reader, RPC request tracker, Base64 decoder and Blob sink. The server
uses the real authorized attachment range reader and mobile reply budget. An HTML video
uses the production player's Blob media fragment and records `requestVideoFrameCallback`
after muted play; it is not a mount of the normal navigation/UI or the React playback component.
Elapsed time starts before capability probing and includes transfer and player startup.
The final SHA-256 must match, and seeking to one second must complete.

Latest recorded run (one sample per cell, while dependency installation was active):

| Injected request delay / shared outgoing bandwidth | Window | Download s | First frame s | Status P95 ms | Status max ms |
| -------------------------------------------------- | -----: | ---------: | ------------: | ------------: | ------------: |
| 0 ms / uncapped                                    |      1 |      0.542 |         0.697 |           4.1 |           4.1 |
| 0 ms / uncapped                                    |      3 |      0.535 |         0.570 |           8.1 |           8.1 |
| 100 ms / uncapped                                  |      1 |      9.462 |         9.493 |         113.4 |         129.3 |
| 100 ms / uncapped                                  |      3 |      3.160 |         3.186 |         103.8 |         103.8 |
| 100 ms / 20 Mbit/s                                 |      1 |     20.348 |        20.374 |         233.9 |         248.4 |
| 100 ms / 20 Mbit/s                                 |      3 |     11.723 |        11.753 |         432.8 |         464.1 |

All six runs downloaded exactly 20,971,520 bytes, matched SHA-256
`cbaed735b198a73a4c735ca35fa546b257fbb6448b80fa57d31009b8df16ce7f`, and sought to one
second. Observed host range occupancy never exceeded the selected window. At 100 ms,
the script also aborts three in-flight reads and separately simulates a generation change
and disconnect, then delivers late replies: all reads reject and tracker size stays zero.

The bandwidth model serializes response bytes FIFO; it explicitly exposes the fairness
cost: faster bulk transfer can add approximately 200 ms to small-request P95 here. This
is a bounded three-frame burst, not a priority guarantee. On very slow links it can cost
more. Actual Direct/Relay framing, encryption, relay quotas, packet loss and iPhone CPU
were not reproduced; the reported minute-scale symptom's additional cause is unresolved.

The existing four `agent-session-attachment-paged-read.test.ts` invariants passed using
an esbuild bundle and isolated Vitest 5.1.2 config while root dependencies were unavailable:
exact roundtrip, oversize/version refusal, out-of-order assembly, and rejected prefetch /
early iterator return without unhandled rejections. No new UI unit tests were added.
After dependency setup, the normal command
`ORCA_BACKGROUND_LAUNCH=1 pnpm test src/shared/agent-session/agent-session-attachment-paged-read.test.ts --maxWorkers=2`
also passed all four tests. `mobile/node_modules/.bin/tsc --noEmit -p mobile/tsconfig.json`
passed. Targeted oxfmt/oxlint and `git diff --check` pass. `pnpm check:changed` initially
found five diagnostic-script type assertions; these were replaced with a typed browser
global and schema parsing, and the final gate passed all 18 checks in 42.9 seconds.
`pnpm build:mobile-web` passed, producing verified build ID
`a434f08f9f3c09d9edf41b678dfc5c38bdca9f1d47de88adb0d5efefb73f76ce`.

The first published implementation commit is `d2b0403fa5c91e84d416b724b1adbf0399f8f10a`;
the verified follow-up is `9533ea990f1cf0a488b309055e5ca517aba0be1e` (diagnostic-script
assertions and evidence only).

## iOS normal-entry verification: blocked by local simulator tooling

Independent device: `7426F61B-7B66-49C4-A9B7-00001DE8BB3A`, named
`Orca Attachment 62173 Isolated`, iPhone 17 Pro / iOS 26.5, Xcode 27.2 (27B52).
No existing iOSAssistant device was used. `mobile` frozen install succeeded.

```sh
cd mobile
ORCA_BACKGROUND_LAUNCH=1 pnpm native ensure ios --device 7426F61B-7B66-49C4-A9B7-00001DE8BB3A
```

This reached fingerprint `dfa2a311b07d` MISS and successful Expo prebuild, then lacked
CocoaPods and attempted `gem install cocoapods --no-document` on system Ruby 2.6.
The command was stopped before installation/launch: Expo's subsequent simulator launch
calls `activateWindowAsync`, ignoring the background environment variable. Further work
uses temporary user-space CocoaPods and separate xcodebuild/simctl commands.
Bundler 2.4.22 and CocoaPods 1.16.2 now install under `/tmp/orca-62173-tools/gems`, using
ActiveSupport 6.1.7.10, concurrent-ruby 1.3.4 and ffi 1.17.2 arm64-darwin. ffi 1.16.3
failed with `invalid CFI advance_loc expression` under Xcode 27; the precompiled 1.17.2
package resolved that failure. `bundle exec pod install` completed all 139 pods.
These tools were installed only under `/tmp`; system Ruby and global settings were unchanged.

```sh
# With temporary Node 24.11.1 / pnpm on PATH, from mobile/ios:
GEM_HOME=/tmp/orca-62173-tools/gems GEM_PATH=/tmp/orca-62173-tools/gems BUNDLE_GEMFILE=/tmp/orca-62173-tools/Gemfile /tmp/orca-62173-tools/gems/bin/bundle exec pod install
# From repository root:
ORCA_BACKGROUND_LAUNCH=1 xcodebuild -workspace mobile/ios/Orca.xcworkspace -scheme Orca -configuration Debug -sdk iphonesimulator -destination id=7426F61B-7B66-49C4-A9B7-00001DE8BB3A -derivedDataPath /tmp/orca-62173-tools/DerivedData -jobs 2 CODE_SIGNING_ALLOWED=NO build
```

The local build progressed through ReactFabric without a compiler error, then was
intentionally interrupted to avoid duplicating the HTML worker's build on this heavily
loaded host. That worker's same native fingerprint
`dfa2a311b07d59d5765ded1d8e46d003fbdbc760` completed `BUILD SUCCEEDED`, exit 0;
its completed `Orca.app` was reused read-only. This change affects the host-served web
bundle, not native-shell inputs. Both web packages built successfully:

- Baseline: `b8571bb0784a1271774abe4e4b96dc262a71d95e2d9df8f4dde1b546c77e3a82`.
- Fixed: `a434f08f9f3c09d9edf41b678dfc5c38bdca9f1d47de88adb0d5efefb73f76ce`.

A localhost synthetic host (port 16768) and Metro (18081) were prepared with independent
pairing data, a 20 MiB generated video, 100 ms delayed real attachment reads, and chat /
work-item fixture responses. They were not reached through the iOS UI.

```sh
xcrun simctl boot 7426F61B-7B66-49C4-A9B7-00001DE8BB3A
xcrun simctl bootstatus 7426F61B-7B66-49C4-A9B7-00001DE8BB3A -b
xcrun simctl install 7426F61B-7B66-49C4-A9B7-00001DE8BB3A /tmp/orca-html-ios-derived/Build/Products/Debug-iphonesimulator/Orca.app
xcrun simctl launch 7426F61B-7B66-49C4-A9B7-00001DE8BB3A com.stably.orca.mobile
```

First boot spent over 12 minutes in data migration, reaching CoreLocationMigrator.
A single shutdown/boot of this device returned to the same migration and exceeded
five minutes again. The system log reports
`Migration plugin com.apple.locationd.migrator still running after 5 minutes` and a
precautionary stackshot for a possibly hung migration. The screenshot shows the Apple
logo/progress bar, not Orca; the emulator accessibility request timed out. Installation
and launch were attempted but did not return while the simulator was blocked; both
were explicitly terminated with SIGTERM (exit 143), not reported as successful. The
isolated device was subsequently shut down successfully with a 30-second bounded command.
No migration bypass, runtime modification, global service restart, or existing-device
reset was performed. This is a simulator startup failure, not a video transfer measurement.

Local diagnostic artifacts are under `/tmp/orca-62173-tools/`: `pod-install.log`,
`xcodebuild.log` (intentionally interrupted), `simulator-first-boot.log`,
`simulator-reboot.log`, `migration-detail.log`, `boot-state.png`, and
`simulator-launch.log`. These system logs are not committed or uploaded.
A coordinated second attempt used a separate temporary device set and iPhone 16 / iOS
26.5. The HTML worker observed boot completion in 83 seconds, successful installation,
and successful launch after one 25-second launch timeout. Its screenshot shows Orca's
Development Build / Metro confirmation screen. Because the current emulator backend and
serve-sim only enumerate the default device set, we identified the official cross-set
`simctl clone <device> <name> <destination device set>` route. The worker cloned only this
synthetic device to the default set; clone `9BD1D8F2-16A5-4490-947C-CE2FC7BA98B8`
booted in 12 seconds, attached, launched, and returned an accessibility tree.

The next blocker was actual input: the helper refused taps because Device Hub owned
input. The documented repair was applied only to this synthetic device; subsequent
helper kill/attach did not return for minutes, the previous helper exited, and the AX
port refused connections. Attach and AX later recovered, but another tap again returned
`emulator_input_blocked` and the confirmation screen did not change. The final blocker
is persistent Device Hub input ownership, not permanent helper failure. The worker did
not quit the shared Device Hub or restart Orca services, which could disrupt other work. No video pairing, attachment tap, progress
screen, or first frame was reached on this alternative either. These alternative-device
observations are the HTML worker's coordinated evidence, not a video measurement.
Its local screenshot is `/tmp/orca-html-e2e/alternate-app.png`.

The two video fixture hosts (16768 baseline, 16769 fixed) had separate synthetic pairing
keys and the same video file / 100 ms delay. They and Metro were stopped after validation
was blocked; their prepared assets and logs remain under `/tmp/orca-62173-tools/` for
resumption. No iOS progress, first frame, Direct/Relay comparison, MOV playback, or
normal-entry acceptance is claimed. Completing that acceptance requires a working
background simulator input path or an independently available test device.

Merge point with HTML preview work: only the audio/video download effect in
`MobileChatAttachmentFilePreview.tsx` changes; the route dispatch and imports are untouched.

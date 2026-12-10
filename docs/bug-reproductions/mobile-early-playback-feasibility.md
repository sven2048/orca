# Mobile early playback: feasibility and architecture decision

Investigation date: 2026-12-10. Inspected production baseline:
`1cb67ce33924e9f6a57aff43b97212a5f88232b4` on
`sven2048/mobile-large-attachment-preview`. That validated adaptive-download branch is
unchanged. This diagnostic/report lives on `sven2048/mobile-early-playback-investigation`.
No production code, native deployment, public protocol, or persistent service changed.

Validation: the diagnostic completed with exit 0; targeted `pnpm exec oxlint` and
`pnpm exec oxfmt` passed. `ORCA_BACKGROUND_LAUNCH=1 pnpm check:changed` passed all
31 checks in 70.1 seconds, after replacing a diagnostic-only type assertion flagged
by the first gate run. Gate log: `/tmp/orca-62173-tools/early-playback-gate-final.log`.

## Finding

**Early playback has not been delivered or demonstrated through the normal mobile
attachment entry.** It cannot be enabled by supplying an existing authorized URL:
the repository has the necessary authenticated byte reads, but no mobile player adapter
that requests those bytes on demand. A local browser probe demonstrates the potential
of Range playback, not a working phone feature. The requested architecture gate applies
to the native recommendation below, so implementation stops at this decision record.

The previous real E2EE/TCP diagnostic still measures approximately 185.846 seconds of
file wait at 1 Mbit/s for a 20 MiB attachment; its player is created only afterward.
See [the adaptive-download evidence](mobile-large-attachment-preview.md) for the full
conditions, limitations, and foreground RPC tails. Early playback cannot remove the
bandwidth needed for a whole file, and uninterrupted playback additionally depends on
the encoded bitrate being below effective throughput (or sufficient prebuffering).

## Existing paths and reuse boundaries

| Owning code                                                                                                         | What exists                                                                                             | Why it does not already provide phone early playback                                                                                              |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mobile/src/files/session-documents/use-mobile-file-tap-handlers.ts`, `mobile/src/bots/items/bot-item-file-open.ts` | Both stored-attachment entrances select `source: chatAttachment`                                        | Both reach the same current preview route; no alternative media stream is selected                                                                |
| `mobile/src/files/attachments/MobileChatAttachmentFilePreview.tsx`                                                  | Authenticated range iterator, abort/dispose, loading progress                                           | Only after the iterator finishes does `sink.finish()` set `ready`; only `ready` mounts `MobileMediaPlayback`                                      |
| `mobile/src/files/media/mobile-media-preview-cache.ts`                                                              | In-memory parts become one Blob URL                                                                     | Blob is a finished snapshot, not an appendable byte-range resource                                                                                |
| `mobile/src/files/attachments/mobile-chat-attachment-read.ts`                                                       | Existing arbitrary offset/length reads with snapshot, runtime and connection-generation guards          | Reusable transport and authorization; the browser video element cannot itself call an RPC function                                                |
| `src/main/media/media-preview-protocol.ts`, `media-range-response.ts`, `preview-grant-registry.ts`                  | Electron `orca-media://` grants, GET/HEAD/206/416, cancellable Range body, renderer-lifetime revocation | Registered only in Electron; grant lifetime is desktop WebContents, not a phone page; not an HTTP service or a Relay URL                          |
| `src/main/media/preview-grant-range-read.ts`                                                                        | Renderer-owned PDF byte reads                                                                           | PDF-only IPC, no browser media URL                                                                                                                |
| `src/renderer/src/web/preload-api/filesystem/web-media-preview-grant.ts`                                            | Desktop web fallback                                                                                    | Also waits for all chunks before making a Blob                                                                                                    |
| `mobile/src/mobile-web-shell/native-capabilities/media-handle-registry.ts`                                          | Session-owned picker/clipboard file handles                                                             | Upload/staged local-file reads, not remote playback or a growing download source                                                                  |
| `mobile/modules/orca-mobile-web-shell/ios/MobileWebShellDocument.swift`                                             | Manifest-asset custom-scheme handler                                                                    | Reads complete manifest-listed assets, returns 200; does not broker remote ranges; HTTP(S)/WS(S) and Service Worker APIs are deliberately blocked |
| iOS `MobileWebShellCsp.swift`, Android `MobileWebShellCsp.kt`                                                       | Native-enforced `media-src blob:`                                                                       | Bundle/meta changes cannot relax this policy to admit a network or custom media URL                                                               |

Neither `MediaSource`/`ManagedMediaSource` playback nor a MP4 demux/remux dependency is
present in the mobile source/dependency manifest. An unrelated comment referring to
`fs.readFileStream` is not evidence of a usable phone media endpoint. Document/share
native verbs also consume downloaded files and do not supply a streaming player.

## Mac synthetic probe

Reproduce with the existing synthetic generator and new diagnostic:

```sh
ORCA_BACKGROUND_LAUNCH=1 swift docs/bug-reproductions/mobile-attachment-synthetic-video.swift /tmp/orca-range-synthetic.mp4
ORCA_BACKGROUND_LAUNCH=1 pnpm exec tsx mobile/scripts/repro-attachment-range-feasibility.mts /tmp/orca-range-synthetic.mp4 '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
```

Mac, Node 24.11.1, headless Chrome, viewport 390 × 844. Real
`createMediaRangeResponse` is exposed by a temporary loopback HTTP server **without
Orca authentication**, with 100 ms before each response and an aggregate 125,000 bytes/s
body gate in 8 KiB pieces. The server/browser are closed on exit. No network settings
change. This is neither E2EE/Relay nor the normal React preview route/player component.

The original H.264 file is 74,522 bytes, two seconds, with `ftyp`, `mdat`, `moov`.
An incompressible `free` box pads it to exactly 20,971,520 bytes. The near-index case
appends padding; the tail-index case inserts padding before `moov`, leaving all media
sample offsets intact. **Most bytes are padding, not video:** this probes index lookup
and early decode, not sustained playback of a 20 MiB encoded movie. Recorded results
are one run per case, after correcting the diagnostic's extended-box parser and its
attempt to inspect a SourceBuffer after the browser removed it.

| Case       | First presented frame | Server body bytes sent at first frame | Playback ended | Waiting events after first frame | Seek back to 1 s |
| ---------- | --------------------: | ------------------------------------: | -------------: | -------------------------------: | ---------------: |
| Near index |               0.995 s |                               106,496 |        3.004 s |                                0 |           8.6 ms |
| Tail index |               1.332 s |                               131,072 |        3.324 s |                                0 |           7.9 ms |

Frame is measured by `requestVideoFrameCallback` after muted play. Byte count is server
body writes, **not** verified client receipt. Tail requests were `bytes=0-`,
`bytes=20938752-`, and `bytes=98304-`; the browser reached the tail index without
downloading the intervening padding. Seek was within the already decoded two-second
clip; unbuffered seek and long continuous playback remain untested. HTTP bytes omit
Base64 and E2EE overhead; these times are not a comparable 186-second-to-1-second
end-to-end improvement claim.

Near SHA-256: `2b90220a0949fe1f25bc29874d0eebbec489cc500ad7a511f274a2d081b85ab3`.
Tail SHA-256: `6a1914519806271fd851c0ce85a68a81ecd4d9c29665a88d7dbec4bdb1748fd7`.
Local output: `/tmp/orca-62173-tools/range-feasibility.jsonl` (stderr log empty).

Two negative probes also completed:

- Applying the shell's `media-src blob:` directive blocks the HTTP media URL with a
  `media-src` CSP violation. This browser check is consistent with the native policy;
  it does not validate native scheme support.
- Appending the original nonfragmented MP4 to a MediaSource SourceBuffer using its
  actual `avc1.64001e` codec produces `SourceBuffer error`, removes the source buffer,
  and sets media error 4. Passing received MP4 chunks directly is insufficient.

## Recommendation and strongest alternative

**Recommended next design: an optional, page-session-scoped native playback capability
backed by the existing snapshot-pinned attachment RPC reader.** Use an AVPlayer resource
loader on iOS to request only needed ranges, including tail indexes and seek targets;
present it through the native shell rather than relaxing WebView network isolation.
Reuse the existing native verb/session lifecycle and native document presentation
pattern. The browser control bridge needs a new negotiated verb; host wire methods can
remain unchanged. This needs a native iOS release and an Android implementation or
explicit existing-download fallback. No permanent HTTP listener is recommended.

This is a design recommendation, not a tested AVPlayer implementation. In particular,
resource-loader scheduling, cancellation and codec behavior must be proved on an
isolated native device before selecting the final UI presentation. It changes deployment
and adds a bridge contract, so it must not be treated as a small web-bundle fix.

**Strongest alternative: web-only ManagedMediaSource/MediaSource with a maintained
MP4 demux/remux library.** Keep existing authenticated RPC and `media-src blob:`;
read index bytes, convert supported nonfragmented samples to fragmented MP4, and feed
a bounded SourceBuffer. It can ship without a native release for compatible WebViews,
but requires new parsing/index/remux, keyframe/time mapping, audio-video synchronization,
seek eviction and memory-limit logic. Arbitrary MOV codecs/edits need an explicit
support matrix and whole-download fallback; an MP4 extension alone is insufficient.
The [W3C ISO BMFF byte-stream specification](https://www.w3.org/TR/mse-byte-stream-format-isobmff/)
requires initialization/fragment structure, explaining the plain-MP4 failure.
[WebKit introduced Managed Media Source on iPhone in Safari 17.1](https://webkit.org/blog/14735/webkit-features-in-safari-17-1/);
[Apple documents the AirPlay alternative or disableRemotePlayback requirement](https://developer.apple.com/videos/play/wwdc2023/10122/).
Neither statement proves availability in Orca's embedded WKWebView; capability and codec
checks there, including background/foreground and memory eviction, are still required.

For both choices, old hosts and shells retain the complete-file path. Negotiate only
optional new native capability (native option), or feature-detect codec/API support
(web option); do not alter the attachment storage format or existing RPC schema.
Rollback disables the new entry selection and uses the existing download path. Native
rollback leaves an unused capability until the next app release; web rollback ships
the prior bundle and removes the optional remux dependency. Neither needs data migration.

## Required boundaries and remaining acceptance

- Keep the adaptive branch unchanged until normal chat **and** work-item early-frame
  playback pass. No rendered normal-entry early-frame result is claimed here; source
  tracing proves the current route waits for EOF, and the local probe uses a different
  URL path on purpose. Do not repeat the blocked shared Device Hub input route.
- Any new range scheduler must retain the connection/runtime/snapshot pin through all
  seeks, reject mixed file versions, stop reads on close/disconnect/route replacement,
  discard late replies, revoke per-page handles, and bound sparse cache memory. Retry
  or Direct/Relay transition creates a fresh session; no silent cross-epoch stitching.
- Preserve foreground fairness: one outstanding read on narrow links, at most two on
  fast links initially, bounded lookahead, and smaller demand reads where useful.
  Media players may request several ranges concurrently; cap the aggregate, not just
  each HTTP/resource-loader request. Existing JS priority cannot reorder bytes already
  queued to TCP. The adaptive baseline's narrow-link small-RPC P95 is still about
  2.19 s, not a low-latency guarantee; early playback should improve this, not hide it.
- Before approval of a production implementation, measure first frame, file wait,
  ten-plus seconds of continuous playback, stalls, and seeks into unbuffered media
  on real encoded synthetic MP4/MOV with head/tail indexes and several bitrates.
  Run foreground `status.get`/terminal actions concurrently over the actual v2 path
  at 1 Mbit/s + 100 ms and faster conditions; compare P95/P99 to the retained baseline.
  Test supported legacy/Direct/Relay downgrade, abort, version change, cache release,
  and unsupported-codec fallback. Real iPhone transport mode remains unconfirmed.

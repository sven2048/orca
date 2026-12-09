# Mobile stored HTML attachments

Issue: https://github.com/stablyai/orca/issues/62174

## Entry points and decision

At fork main `d07178b9ec6ea7ab3c5c0aba210b56949c93b85b`, the shared attachment classifier returns `text` for HTML. `MobileChatAttachmentRoute` previously sent that classification directly to the paged text viewer. Workspace HTML already had `MobileHtmlPreview`, but stored attachments did not reach it.

Chat attachment actions use the chat file opener. Work item comment attachments use `openBotItemFile`; attachment-store paths select `source: 'chatAttachment'`. Both reach the same mobile attachment route, retaining the selected host and execution host. Files in a bot's folder still use the workspace file preview. No git worktree is required for stored attachments.

The route now recognizes `.html` and `.htm` with the existing mobile artifact classifier and shares the Markdown document reader and Preview/Source chrome. The renamed document reader retains snapshot-pinned range reads, strict UTF-8 decoding, a 512 KiB budget and abort checks. HTML is rendered only when complete; larger files retain the paged Source view. A new attachment/host remounts the document component, discarding old reads and resetting Preview. Markdown keeps its existing truncated preview and workspace-resolved links; text, SVG, CSV and media keep their existing routes.

## Security and lifecycle

This uses the existing `MobileHtmlPreview` without changing its permissions:

- `srcdoc` lives in a sandbox without scripts or same-origin access; attachments receive no native bridge grant.
- The native shell checks main-frame identity before accepting bridge messages. Attachment reads still use the authenticated `agentSessionAttachment.readTextChunk` operation and the host's attachment-store path checks.
- Shell CSP blocks forms, objects, workers and arbitrary nested documents. Styles and embedded images follow the existing policy; HTTPS images are allowed and may reveal that the document was viewed. This is not an offline-only renderer. Referrer suppression is inherited from the shell.
- Supported shells cancel navigation and offer user-activated external links to the existing host opener. Older web shells remove link affordances and omit the sandbox navigation token. File access is not granted and relative assets are not resolved against the attachment's host directory.
- Closing, switching attachments or changing the reader connection aborts pending reads; stale replies cannot publish content. Preview/Source switches do not grant additional permissions.

Interactive script-driven prototypes and multi-file websites are outside this static-preview feature. The original source stays available.

## Validation

Only synthetic attachments were used, including the standalone HTML in the issue and Chinese/emoji text.

- Four targeted mobile test files passed (13 assertions/tests): document reader, inert-link rewrite, existing file-preview responses, and work-item file routing. Changed TypeScript files passed mobile oxlint and oxfmt.
- `pnpm check:changed` passed all 19 checks after adding the new fallback message to the English catalog; `pnpm -C mobile typecheck` passed. Node 24 and pnpm 12.18.0 were used with `ORCA_BACKGROUND_LAUNCH=1`.
- Existing framework-free Swift `MobileWebShellChecks` compiled and passed, covering native policy decisions. No new exploit payloads were created.
- A temporary browser harness bundled the actual attachment route, document component, bounded reader and `MobileHtmlPreview`, with synthetic RPC and app-chrome adapters. Headless Chromium at 390 × 844 showed the original route selecting source; the changed route rendered the issue heading with computed `rgb(65, 105, 225)`, paragraph, Chinese and emoji. Source switching, refusal to frame a 524,289-byte document, and switching away during a delayed read passed. Screenshots and scripts remain local at `/tmp/orca-html-{baseline,preview}.png`, `/tmp/orca-html-{render,browser}.mjs`. This proves browser rendering and route integration, not native UI fidelity or live pairing.
- Created independent simulator `Orca HTML Attachment Isolated` (`39FABA23-CBBA-4346-B3C6-E0E34AF79AAF`, iOS 26.5). Existing iOSAssistant devices were not touched. `expo prebuild --platform ios --no-install` succeeded; a headless Xcode simulator build failed at `[CP] Check Pods Manifest.lock`, requesting `pod install`. CocoaPods was not installed on this machine. No application reached the device, so paired chat/work-item before/after screenshots, actual native navigation and remote-host end-to-end behavior remain unverified.

The only expected overlap with the independent video-download change is the import section and early document branch of `MobileChatAttachmentFilePreview.tsx`; media implementation was not changed.

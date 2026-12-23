# Development

Requirements for the development of Qortal-Hub from sources:

- installation of Node.js 22.12 or newer from the [official site](https://nodejs.org/en/download)
- Python 3.9+ and Git on PATH for Reticulum networking during Electron development
- an IDE like vscode or Intellij, or similar tools
- some knowledge of React and its ecosystem

## Running Qortal-Hub while developing

Browser-only development:

Follow these steps:

- install dependencies: `npm install`
- `npm run dev`
- open the browser at page `http://localhost:5173/`

## Running tests

```bash
npm test             # watch mode
npm test -- --run    # single run, as CI does
npx vitest run <path>  # one file (also watch-free)
```

Run tests through `npm test`, not `npx vitest` directly, at least once from a
clean checkout. The `pretest` script compiles the worker threads in
`electron/src/*.worker.ts` into `electron/build/src/`, which is a gitignored
build output. Several Reticulum suites spawn those workers by absolute path, so
without the compile they fail with `Cannot find module
'.../electron/src/reticulum-resource.worker.js'` — which surfaces as the
misleading `Resource worker unavailable during assembly` rather than anything
mentioning a missing build. `npx vitest run <path>` is fine once the workers
exist.

## Q-Chat scenarios

Behaviour that used to be checked by hand with two accounts is covered by
scenarios: real `ReticulumChatManager` instances over the real SQLite schema,
with synthetic identities, no Core and no Reticulum daemon.

```bash
cd electron && npx tsc -p tsconfig.json   # scenarios load electron/build/
npm run test:scenarios                    # every scenario
npm run test:scenario -- notification-reply   # one scenario
```

Scenarios need `electron/build/` compiled — they load it with `require`, and
`npm test`'s `pretest` only compiles the workers. CI does this in
`.github/workflows/scenarios.yml`, which is separate from the Vitest job for that
reason.

Adding one: drop a file in `electron/scenarios/scenarios/` default-exporting
`{ name, delivery, run }`, and read `electron/scenarios/readme.md` first — it
records the failures that cost the most time (peer hashes must be hex, the full
`signLocalFields` shape is mandatory, subscriptions must be exchanged, and an
event body travels as a resource rather than a wire message).

`delivery: 'resource'` means the event travels the full transport — publish,
notice, resource fetch, store — which is the default for the notification
scenarios. `delivery: 'direct'` hands an event straight to the reader's accept
path with the transport skipped, and is used only where the transport is
deliberately out of scope. Anything claiming delivery coverage must use
`'resource'`.

Electron development with Reticulum networking:

- install root dependencies: `npm install`
- sync Electron after web/native changes: `npx cap sync @capacitor-community/electron`
- move into Electron folder: `cd electron`
- install Electron dependencies: `npm install`
- start the desktop app: `npm run electron:start`

On first run, Electron installs the Qortal Reticulum runtime from `https://github.com/Philreact/Reticulum.git@master` plus LXMF into `electron/resources/reticulum-runtime/venv`. If that runtime gets stale or broken, rebuild it with:

```bash
cd electron
rm -rf resources/reticulum-runtime/venv
npm run bundle:reticulum-venv
```

## Opt-in renderer CPU profiling (Linux development)

From the repository root, with dependencies installed in both projects:

```bash
nvm use 24
npm run profile:renderer
```

This builds the renderer with source maps, syncs Electron, and launches a
profiling instance. Each main window and Q-App webview gets one capture:
by default it waits 60 seconds after that renderer's first `dom-ready`, then
records for 900 seconds. Reproduce the slowdown during the recording.
The app stays open after recording finishes.

For a shorter capture:

```bash
QORTAL_RENDERER_PROFILE_SECONDS=60 QORTAL_RENDERER_PROFILE_DELAY_SECONDS=10 npm run profile:renderer
```

The terminal prints `[RendererProfile]` messages with the start and saved file
path, even when ordinary development logs are disabled. Profiles are saved under
Electron's `userData/renderer-profiles/` directory as `.cpuprofile` files, with
`main-shell` or `qapp-guest` labels. Load a saved file in Chrome DevTools'
Performance panel. Keep the matching build and its source maps when inspecting it.
These are JavaScript CPU samples, not a React render-count or GPU profiler.

Keep DevTools closed on the target renderer during capture: Electron's debugger
can disconnect when DevTools opens. Closing or crashing a renderer also cancels
its unfinished capture. Other renderers continue independently.

After building and syncing, `cd electron && npm run electron:profile-renderer`
starts another profiling session without rebuilding the web assets. The normal
`npm run electron:start` command does not enable recording. Profiling is disabled
in packaged apps. The underlying explicit flag is `--profile-renderer=SECONDS`
(with `--profile-renderer-delay=SECONDS`); the bare activation flag defaults to
60 seconds with no delay. Durations are capped at one hour.

Source maps are enabled only for the profiling build. Run a normal `npm run build`
and sync again when returning to a normal build or before packaging.
The profiling build targets Electron with native top-level await, bypassing the
compatibility transform that would invalidate source maps. Normal builds retain
their existing browser targets. Profiles from older builds must be inspected with
their matching assets; rebuilding does not repair an existing recording's maps.

## A tab's memory in Dev Mode

With Dev Mode on (Settings), pointing at the tab of a Q-App, a website or a
Dev Mode preview shows a card with its name and two figures for the process
of its page:

- **Memory**: the process's private memory footprint, the memory only this
  process holds, as Chromium's task manager counts it.
- **JS heap**: the JavaScript heap in use.

They are read from the moment the pointer is on the tab, and again every two
seconds while the card shows. They go when it closes, so a later look starts
afresh. Nothing is read while the tab is dragged or its menu is open, nor once
Escape has closed the card with the pointer still on the tab, until the card
shows again or the pointer comes back. While the card shows, screen readers read
it as the tab's description. Sizes count as Chromium's task manager counts them:
Electron gives both figures in KB of 1,024 bytes, and 1 MB is 1,024 KB, so the
task manager's 40,960K shows here as 40 MB.

Hub's page asks the preload in the tab's webview
(`electron/src/qapp-guest-memory.ts`), which reads its own process with
`process.getProcessMemoryInfo()` and `process.getHeapStatistics()` and answers
Hub's page alone: the page in the tab has no way to ask or to answer. A page
that doesn't answer within 1.5 seconds shows as not responding: a busy one, or
one still loading, after a reload say. An asleep tab has no process, and its
card says it sleeps. A tab with no page to ask, such as a private app's tab
still being downloaded and decrypted again, or one showing an error, says its
page isn't loaded. Frames from another site run in processes of their own and
are not counted. Each webview has a process of its own, also two tabs of one app
(measured with Electron 44); should Chromium ever put two tabs in one process,
both show that process's figures.

Outside Dev Mode nothing is read, and the tabs show the cards they showed
before.

## Developer Tools

View > Toggle Developer Tools (Ctrl+Shift+I, or Option+Command+I on a Mac)
works from the Hub page, from inside a Q-App, a website or a Dev Mode preview,
and from the DevTools beside an app:

- With the tab of a Q-App, a website or a preview on screen, it shows or hides
  that tab's DevTools, docked at the right of the tab. Drag the line between
  them to change the width (Hub keeps it for every tab), or move it with the
  arrow keys; the cross above the DevTools closes them. Each tab keeps its own
  DevTools open or closed.
- Otherwise (Home, Hub's own pages, a Hub window or dialog with the keyboard,
  or Hub locked) it opens the Hub page's own DevTools, which Electron docks at
  the window's side as before. Typed inside an app or the DevTools beside it,
  the keys act on that tab even while the Hub page counts one of its windows
  as having the keyboard: no Hub window has it then. The page goes by focus
  events, which a window in the background doesn't get, so a dialog that
  closes then can leave it wrong; a click into an app brings no focus event
  to put it right.

With Dev Mode on, Inspect element in the right-click menu of an app opens that
tab's DevTools the same way, on the element. A Home widget has no tab, so its
DevTools still open in a window of their own.

A Q-App is a webview, a page of its own: the Hub page's DevTools don't show
inside it, and Electron opens a webview's own DevTools in a separate window.
Hub shows them instead in a view that main puts over the panel beside the app
(`electron/src/devtools-dock.ts`, `src/components/Apps/DevToolsPanel.tsx`).
Electron 44 connects DevTools shown in such a view, but not in a webview of
the Hub page. The view is drawn above the Hub page, so it hides while
something of Hub's is over the panel (a dialog, menu, card, tooltip or toast),
while Hub is locked, and while the line beside it is dragged; the panel stays
empty until it shows again.

## Build Qortal-Hub from Source

### Regular Linux desktop AppImage

From a desktop source checkout (`develop` on this fork), run:

```bash
./build-appimage.sh
# Equivalent root npm entry point:
npm run build:appimage
```

Choose either command. The script invokes Phil's packaging command from
`electron/`:

```bash
npm run electron:make-lin-docker-appimage
```

The Linux host needs Git, npm, GNU tar, timeout and a running Docker engine (or Podman via
`CONTAINER_CMD=podman`). Node 22, Python, the Go compiler, native module rebuilds
and Reticulum freezing run inside the Debian 11 container. It installs locked
dependencies in both npm projects, builds the standard production renderer,
syncs Capacitor, clears stale compiled Electron output, builds the desktop
transport sidecar, builds FFmpeg and FFprobe for the target and packages the
AppImage with publishing disabled. No manual renderer preparation or host Go
override is required.

Stage new source files before building. The wrapper streams the current contents
of Git-tracked files into a disposable container. It leaves dependencies,
unpacked trees and intermediate files there. The host receives the installers,
update metadata and build receipt only. A failed build or checksum mismatch
leaves the previous AppImage in place. No recursive ownership changes run on
shared folders. Older unpacked folders on the host may belong to earlier builds.

The image installs CMake 3.31.6 and Meson 1.7.2 for llama.cpp and dav1d.
The Electron install limits Ninja to three compile jobs when llama.cpp falls
back to a source build. FFmpeg uses four jobs. These limits keep builds
within the Docker VM's memory budget on hosts with many CPU cores.

Debian 11's final packages now come from the official Debian archive, including
`bullseye-security`. The build image uses those archived repositories with Debian
signature verification; metadata expiry checks are disabled only for those
archive entries. This preserves the glibc 2.31 build baseline. If an older build
fails with `404 Not Found` for `deb.debian.org/debian-security` packages, pull the
latest `develop` and rerun `./build-appimage.sh`; the changed Dockerfile rebuilds
the dependency layers automatically. Host APT configuration is unaffected.

The Go sidecar provides the regular desktop app's QUIC/MASQUE transport. It is
also shared by other Hub variants; using Go does not select a hosted build.
Its compiler uses `-buildvcs=false` because Git metadata inspection can fail on
container bind mounts with a different owner. Source branch, commit and dirty
state remain recorded in `electron/dist/desktop-build.json`. If an older build
stops at `error obtaining VCS status`, pull the latest `develop` and rerun the
normal build command.

The build refuses `hosted-access` / `hub-daemon` branches and tracked hosted
runtime code. It prints the actual branch, commit and dirty state. An unavailable
container engine stops the build before changing outputs; there is no native
packaging fallback.

Successful output:

- `electron/dist/Qortal-Hub.AppImage`
- `electron/dist/desktop-build.json`: desktop variant, Docker command, source
  commit/dirty state, tool versions, Reticulum source and artifact SHA256.

The container checks rebuilt SQLite and frozen Reticulum binaries against the
glibc 2.31 baseline, and checks the SQLite binary actually included in the
package. Its SQLite smoke test uses Electron's runtime after the Electron ABI
rebuild. Keep the receipt with the AppImage when sharing a test build.

### Native development and other packages

Follow these steps:

- install dependencies: `npm install`
- `npm run build`
- `npx cap sync @capacitor-community/electron`

- move into electron folder: `cd electron`
- `npm install`
- `npm run build`

Alternatively you can start the app:

- `npm run electron:start`

Reticulum is bundled as a native binary for packaged Electron builds. Use Docker
for Linux packages so the native binaries build on Debian 11 with an older glibc
compatibility baseline:

- Linux x64: `npm run electron:make-lin-docker` or `npm run electron:make-lin-docker-appimage`
- Linux arm64: `npm run electron:make-arm-docker` or `npm run electron:make-arm-docker-appimage`
- macOS test releases: root `./build-macos.sh --signing unsigned`
- Windows test releases: root `.\build-windows.ps1` (PowerShell)

The test-release wrappers install both npm projects, rebuild/sync the renderer,
bundle native runtimes and disable publishing. Use the matching OS and
architecture. For certificate signing, optional macOS notarization, artifact
receipts and native GitHub runners, see [desktop test releases](test-releases.md).

Linux arm64 Docker builds from a non-arm64 host require QEMU/binfmt arm64 emulation on the host.

Desktop packaging builds the foreign-wallet engine before creating the app.
The packaging hook checks that both the engine and signer are present in the
finished `app.asar`. Custom staging must also run `npm run build:wallet` from
`electron/` before packaging. `electron-builder --prepackaged` skips packaging
hooks; verify that archive explicitly before using it:

```bash
node electron/scripts/verify-wallet-package.cjs /path/to/resources/app.asar
```

For a runtime check, run `electron/scripts/smoke-packaged-wallet.cjs` with the
packaged Electron executable and `ELECTRON_RUN_AS_NODE=1`, passing the path to
`app.asar`. It uses an empty payload and checks that the packaged signer reaches
its missing-key validation; it does not require a wallet or real keys.

## Contribution guide

See some useful instructions about [contribution](contribution.md).

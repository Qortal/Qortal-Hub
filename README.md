# Qortal Hub

![GitHub tag (latest by date)](https://img.shields.io/github/v/tag/Qortal/Qortal-Hub?label=latest%20version)
[![GitHub Releases](https://img.shields.io/github/downloads/Qortal/Qortal-Hub/latest/total)](https://github.com/Qortal/Qortal-Hub/releases/latest)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](https://opensource.org/licenses/GPL-3.0)
[![Qortal Discord Invite](https://img.shields.io/discord/745037351163527189?color=%237289DA&label=Chat&logo=discord&logoColor=white)](https://discord.com/invite/54UyhB7)

Qortal Hub is the primary interface for Qortal. It brings together the desktop app, and the new real-time reticulum based communication features.

Qortal 2.0 introduced Reticulum-based voice calling, including beta Q-call group calls with up to 15 participants.

For the best experience, run a local Qortal Core. If you just want to explore first or use Qortal without installing anything, hosted (public node, and hosted hub) access is available.

## Highlights

- Primary interface for Qortal users and ongoing UI development
- Reticulum-based direct voice calls and group voice calls
- Beta Q-call group calling with up to 15 participants
- Hosted access for quick entry without a local install
- Local node support for the full Qortal experience
- Built-in support for internationalization and multiple languages

## Hosted Access

You can use Qortal Hub without installing anything on your computer or mobile device.
(NOTE: The hosted access version is still on 1.x.x version of Hub for the time being. New version is local only at the moment.)

- [Qortal Hub](https://hub.qortal.link/)
- [Qortal Go, the mobile version](https://go.qortal.link/)

## Getting Started

1. Download the [latest release](https://github.com/Qortal/Qortal-Hub/releases/latest) or use hosted access.
2. Install and launch Qortal Hub.
3. If you want the full node-backed experience, install and run Qortal Core locally.
4. Once Core is ready, use the chat, wallet, publishing, and voice features from Hub.

## Documentation

- [Reticulum integration](./docs/reticulum.md)
- [Group audio calls](./docs/group-audio-calls.md)
- [Development setup](./docs/development.md)
- [Internationalization guidelines](./docs/i18n_languages.md)
- [Contribution guide](./docs/contribution.md)

## Why Qortal Hub

Qortal Hub is the place where the modern Qortal user experience is centered. It makes it easier for new users to get started while still supporting the local-node workflow that power users prefer.

The app is also the home for newer network-facing features, including Reticulum-powered communication and the evolving Q-call voice experience.

## Need Help?

If you hit a snag, join the community on [Discord](https://discord.com/invite/54UyhB7), join the Qortal private cloud chat (no registration required) - [Qortal Cloud Chat](https://cloud.qortal.org/call/iiip9ufk) visit [qortal.dev](https://qortal.dev).

## Development

Build the regular Linux desktop AppImage from this repository's desktop branch:

```bash
./build-appimage.sh
```

This runs `npm run electron:make-lin-docker-appimage` in `electron/`, including a
fresh renderer build and Capacitor sync inside Docker. Outputs and build
provenance are written to `electron/dist/`. Docker supplies the desktop Go
transport compiler and Reticulum build tools.

For Windows and macOS test packages, use `build-windows.ps1` or
`build-macos.sh`. See [desktop test releases](./docs/test-releases.md) for native
host requirements, signed/unsigned builds and the manual Actions workflow.

For Windows builds on Linux, stage the Windows FFmpeg release and run
`./build-cross-docker.sh win`. See
[Docker cross-builds](./docs/docker-cross-builds.md) for Windows toolchain
validation status and the native Mac runner controller.

See the dedicated page for [development](./docs/development.md).

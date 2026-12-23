#!/usr/bin/env bash
# Build Linux packages inside Debian 11 bullseye (~glibc 2.31) so frozen
# Reticulum binaries are more broadly compatible than CI (ubuntu-22.04).
#
# Usage (from anywhere):
#   ./electron/scripts/run-linux-build-in-docker.sh
#   ./electron/scripts/run-linux-build-in-docker.sh appimage
#   ./electron/scripts/run-linux-build-in-docker.sh arm64
#   ./electron/scripts/run-linux-build-in-docker.sh arm64 appimage
#
# Requires Docker or Podman. Defaults to linux/amd64; arm64 builds use linux/arm64.
# QORTAL_LINUX_BUILD_JOBS overrides the container's detected CPU quota.
# Debian-package xz uses the detected job count, capped at eight for memory.
# A native ARM64 host avoids the much slower x64-to-ARM emulation path.
set -euo pipefail

BUILD_ARCH="x64"
BUILD_PROFILE="full"

case "${1:-}" in
  "")
    ;;
  appimage|full)
    BUILD_PROFILE="$1"
    ;;
  arm|arm64|aarch64)
    BUILD_ARCH="arm64"
    BUILD_PROFILE="${2:-full}"
    ;;
  x64|amd64)
    BUILD_ARCH="x64"
    BUILD_PROFILE="${2:-full}"
    ;;
  *)
    echo "Unknown build arch/profile: ${1}" >&2
    echo "Usage: $0 [full|appimage] | [x64|arm64] [full|appimage]" >&2
    exit 64
    ;;
esac

case "${BUILD_PROFILE}" in
  full)
    PROFILE_LABEL="AppImage + deb"
    ;;
  appimage)
    PROFILE_LABEL="AppImage only"
    ;;
  *)
    echo "Unknown build profile: ${BUILD_PROFILE}" >&2
    echo "Usage: $0 [full|appimage] | [x64|arm64] [full|appimage]" >&2
    exit 64
    ;;
esac

case "${BUILD_ARCH}" in
  x64)
    CONTAINER_PLATFORM="linux/amd64"
    IMAGE_ARCH_TAG="amd64"
    ;;
  arm64)
    CONTAINER_PLATFORM="linux/arm64"
    IMAGE_ARCH_TAG="arm64"
    ;;
  *)
    echo "Unknown build arch: ${BUILD_ARCH}" >&2
    exit 64
    ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ELECTRON_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${ELECTRON_DIR}/.." && pwd)"

SOURCE_BRANCH="$(git -C "${REPO_ROOT}" symbolic-ref --quiet --short HEAD || true)"
SOURCE_COMMIT="$(git -C "${REPO_ROOT}" rev-parse --verify HEAD)"
case "${SOURCE_BRANCH}" in
  hosted-access|hub-daemon)
    echo "Desktop packaging is unavailable on ${SOURCE_BRANCH}. Switch to develop for the regular desktop app." >&2
    exit 65
    ;;
esac
if [[ -n "$(git -C "${REPO_ROOT}" ls-files -- src/hosted/bootstrap.ts daemon/package.json)" ]]; then
  echo "This checkout contains tracked hosted/daemon implementation. Use the desktop develop checkout." >&2
  exit 65
fi
SOURCE_DIRTY=false
if [[ -n "$(git -C "${REPO_ROOT}" status --porcelain)" ]]; then
  SOURCE_DIRTY=true
fi
echo "Desktop source: ${SOURCE_BRANCH:-detached} @ ${SOURCE_COMMIT} (dirty=${SOURCE_DIRTY})"

HOST_MACHINE="$(uname -m)"
if [[ "${BUILD_ARCH}" == "arm64" && "${HOST_MACHINE}" != "aarch64" && "${HOST_MACHINE}" != "arm64" ]]; then
  if [[ ! -e /proc/sys/fs/binfmt_misc/qemu-aarch64 ]]; then
    cat <<'EOF' >&2
Linux arm64 Docker builds from a non-arm64 host require QEMU/binfmt support.

Without it, the container engine can pull a linux/arm64 image but cannot run
commands inside it, usually failing with:
  exec container process `/bin/sh`: Exec format error

Ubuntu / Debian host setup:
  sudo apt update
  sudo apt install -y qemu-user-static binfmt-support

Then re-run:
  npm run electron:make-arm-docker-appimage

Alternatively, run the ARM Docker build on a native Linux arm64 machine.
EOF
    exit 69
  fi
fi

if [[ -n "${CONTAINER_CMD:-}" ]]; then
  if ! command -v "${CONTAINER_CMD}" >/dev/null 2>&1; then
    echo "CONTAINER_CMD=${CONTAINER_CMD} not found in PATH" >&2
    exit 127
  fi
  CTR=("${CONTAINER_CMD}")
elif command -v docker >/dev/null 2>&1; then
  CTR=(docker)
elif command -v podman >/dev/null 2>&1; then
  CTR=(podman)
else
  cat <<'EOF' >&2
Neither 'docker' nor 'podman' was found on PATH.

Install one of them, then re-run:
  npm run electron:make-lin-docker
  npm run electron:make-lin-docker-appimage
  npm run electron:make-arm-docker
  npm run electron:make-arm-docker-appimage

Ubuntu / Debian (simpler, distro packages):
  sudo apt update && sudo apt install -y docker.io
  sudo usermod -aG docker "$USER"
  # log out and back in, then: newgrp docker   # or reboot

Or install Podman (no daemon; rootless works for this script):
  sudo apt update && sudo apt install -y podman

Optional — Docker’s official packages: https://docs.docker.com/engine/install/ubuntu/

Override the engine: CONTAINER_CMD=docker or CONTAINER_CMD=podman
EOF
  exit 127
fi

format='{{json .}}'
if [[ "${CTR[0]##*/}" == podman ]]; then format=json; fi
if ! limits="$(timeout -k 5s 30s "${CTR[@]}" info --format "$format" |
  node "$SCRIPT_DIR/docker-build-limits.mjs")" || [[ ! "$limits" =~ ^[1-4]\ [0-9]+m$ ]]; then
  echo "${CTR[*]} is installed, but its container engine is unavailable." >&2
  echo "Start or connect to the engine, then rerun ./build-appimage.sh from the repository root." >&2
  exit 69
fi

read -r cpus memory <<< "$limits"
IMAGE_NAME="${LINUX_BUILD_IMAGE:-qortal-hub-linux-build:bullseye-${IMAGE_ARCH_TAG}}"
DOCKERFILE="${SCRIPT_DIR}/linux-build.Dockerfile"

echo "Using container engine: ${CTR[*]}"
echo "Building image ${IMAGE_NAME} (${CONTAINER_PLATFORM}, Debian 11 bullseye)…"
"${CTR[@]}" build --platform "${CONTAINER_PLATFORM}" -f "${DOCKERFILE}" -t "${IMAGE_NAME}" "${SCRIPT_DIR}"

# Avoid Docker Desktop's shared filesystem for npm, compilation, packaging
# and cleanup. Only tracked working-tree files enter the private workspace.
cd "$REPO_ROOT"
mkdir -p electron/dist
stage="$(mktemp -d electron/dist/.linux-build.XXXXXXXX)"
trap 'rm -rf -- "$stage"' EXIT
echo "Running ${BUILD_ARCH} ${PROFILE_LABEL} build ($cpus CPUs, $memory memory limit)…"
git ls-files -z | tar --no-recursion -cf - --null -T - |
  "${CTR[@]}" run --rm --init -i --cpus="$cpus" --memory="$memory" --memory-swap="$memory" \
    --platform "${CONTAINER_PLATFORM}" \
    -e "GOMAXPROCS=$cpus" \
    -e "QORTAL_LINUX_BUILD_JOBS=${QORTAL_LINUX_BUILD_JOBS:-}" \
    -e "QORTAL_LINUX_DOCKER_ARCH=${BUILD_ARCH}" \
    -e "QORTAL_LINUX_DOCKER_PROFILE=${BUILD_PROFILE}" \
    -e "QORTAL_DESKTOP_SOURCE_BRANCH=${SOURCE_BRANCH:-detached}" \
    -e "QORTAL_DESKTOP_SOURCE_COMMIT=${SOURCE_COMMIT}" \
    -e "QORTAL_DESKTOP_SOURCE_DIRTY=${SOURCE_DIRTY}" \
    -w /workspace "${IMAGE_NAME}" bash -euc '
      tar -xf -
      # Reserve stdout for the finished packages. Never run npm on the host tree.
      bash electron/scripts/linux-docker-entry.sh </dev/null >&2
      cd electron/dist
      shopt -s nullglob
      tar -cf - desktop-build.json *.AppImage *.deb *.blockmap latest-linux*.yml
    ' | tar --no-same-owner -C "$stage" -xf -

# A broken stream, container error or invalid receipt must leave the last
# known good installers alone. Move the receipt last as the completion marker.
suffix=""
if [[ "$BUILD_ARCH" == arm64 ]]; then suffix=-arm64; fi
app="Qortal-Hub${suffix}.AppImage"
deb="Qortal-Hub-Setup${suffix}.deb"
node - "$stage" "$app" "$SOURCE_COMMIT" "$BUILD_ARCH" <<'NODE'
const fs = require('node:fs');
const [stage, app, commit, arch] = process.argv.slice(2);
const receipt = JSON.parse(fs.readFileSync(stage + '/desktop-build.json'));
const hash = require('node:crypto').createHash('sha256');
if (receipt.source.commit !== commit || receipt.platform !== 'linux-' + arch ||
    receipt.artifact.file !== app || !fs.lstatSync(stage + '/' + app).isFile())
  throw new Error('Unexpected Docker build receipt');
fs.createReadStream(stage + '/' + app).on('data', chunk => hash.update(chunk)).on('end', () => {
  if (hash.digest('hex') !== receipt.artifact.sha256)
    throw new Error('AppImage checksum mismatch');
});
NODE
outputs=("$app")
if [[ "$BUILD_PROFILE" == full ]]; then outputs+=("$deb"); fi
shopt -s nullglob
for metadata in "$stage"/*.blockmap "$stage"/latest-linux*.yml; do
  outputs+=("${metadata##*/}")
done
outputs+=(desktop-build.json)
for file in "${outputs[@]}"; do
  [[ -f "$stage/$file" && -s "$stage/$file" && ! -L "$stage/$file" ]] || {
    echo "Missing or invalid build output: $file" >&2
    exit 65
  }
done
for file in "${outputs[@]}"; do mv -fT "$stage/$file" "electron/dist/$file"; done
echo "Done. Outputs are under ${REPO_ROOT}/electron/dist/"

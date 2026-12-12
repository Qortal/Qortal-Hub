# Debian 11 (bullseye) ~glibc 2.31 — same compatibility class as Ubuntu 20.04, without PPAs.
# Ubuntu 20.04 focal is EOL; deadsnakes often stops publishing for it, breaking apt installs.
# Python 3.9 + libpython come from Debian main. For local Linux Docker package builds only; CI stays ubuntu-22.04.
FROM debian:bullseye-slim

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=UTC

# python3-dev pulls libpython3.9-dev (PyInstaller); python3 pulls libpython3.9-stdlib (.so runtime).
# bullseye is archived; use snapshot.debian.org for consistent package versions + disable valid-until check.
RUN echo 'Acquire::Check-Valid-Until "false";' > /etc/apt/apt.conf.d/99no-check-valid-until \
    && echo 'deb http://snapshot.debian.org/archive/debian/20260824T000000Z bullseye main' > /etc/apt/sources.list \
    && echo 'deb http://snapshot.debian.org/archive/debian-security/20260824T000000Z bullseye-security main' >> /etc/apt/sources.list \
    && echo 'deb http://snapshot.debian.org/archive/debian/20260824T000000Z bullseye-updates main' >> /etc/apt/sources.list \
    && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    nasm \
    pkg-config \
    meson \
    ninja-build \
    zlib1g-dev \
    xz-utils \
    gnupg \
    build-essential \
    python3 \
    python3-pip \
    python3-venv \
    python3-dev \
    fakeroot \
    dpkg-dev \
    rpm \
    squashfs-tools \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# Bullseye's CMake 3.18 cannot build node-llama-cpp (requires >=3.19).
# Pin a 3.x wheel for both x64 and arm64 while keeping the glibc 2.31 base.
RUN python3 -m pip install --no-cache-dir --only-binary=:all: cmake==3.31.10 \
    && cmake --version

WORKDIR /workspace

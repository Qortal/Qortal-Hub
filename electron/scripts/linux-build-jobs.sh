#!/usr/bin/env bash
# Resolve build parallelism from the container's CPU quota, or an explicit override.
set -euo pipefail

if [[ -n "${QORTAL_LINUX_BUILD_JOBS:-}" ]]; then
  if [[ ! "${QORTAL_LINUX_BUILD_JOBS}" =~ ^[1-9][0-9]*$ ]]; then
    echo "QORTAL_LINUX_BUILD_JOBS must be a positive integer" >&2
    exit 64
  fi
  printf '%s\n' "${QORTAL_LINUX_BUILD_JOBS}"
  exit 0
fi

jobs="$(nproc)"
cgroup_root="${QORTAL_LINUX_CGROUP_ROOT:-/sys/fs/cgroup}"
quota=""
period=""
if [[ -r "${cgroup_root}/cpu.max" ]]; then
  read -r quota period < "${cgroup_root}/cpu.max" || true
elif [[ -r "${cgroup_root}/cpu/cpu.cfs_quota_us" && -r "${cgroup_root}/cpu/cpu.cfs_period_us" ]]; then
  read -r quota < "${cgroup_root}/cpu/cpu.cfs_quota_us" || true
  read -r period < "${cgroup_root}/cpu/cpu.cfs_period_us" || true
fi
if [[ "${quota}" =~ ^[0-9]+$ && "${period}" =~ ^[0-9]+$ ]] && (( quota > 0 && period > 0 )); then
  quota_jobs=$(( (quota + period - 1) / period ))
  if (( quota_jobs < jobs )); then jobs="${quota_jobs}"; fi
fi
printf '%s\n' "${jobs}"

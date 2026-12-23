import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = path.resolve('electron/scripts/linux-build-jobs.sh');
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'qortal-build-jobs-'));
  mkdirSync(path.join(root, 'bin'));
  mkdirSync(path.join(root, 'cgroup'));
  writeFileSync(path.join(root, 'bin', 'nproc'), '#!/bin/sh\necho 12\n', {
    mode: 0o755,
  });
  env = {
    ...process.env,
    PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
    QORTAL_LINUX_CGROUP_ROOT: path.join(root, 'cgroup'),
    QORTAL_LINUX_BUILD_JOBS: '',
  };
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const jobs = () =>
  execFileSync('bash', [script], { env, encoding: 'utf8' }).trim();

describe('Linux container build jobs', () => {
  it('uses available processors when there is no CPU quota', () => {
    writeFileSync(path.join(root, 'cgroup', 'cpu.max'), 'max 100000\n');
    expect(jobs()).toBe('12');
  });

  it('respects a cgroup v2 quota and rounds a fractional CPU up', () => {
    writeFileSync(path.join(root, 'cgroup', 'cpu.max'), '150000 100000\n');
    expect(jobs()).toBe('2');
  });

  it('never exceeds the available processor count', () => {
    writeFileSync(path.join(root, 'cgroup', 'cpu.max'), '4000000 100000\n');
    expect(jobs()).toBe('12');
  });

  it('respects a cgroup v1 quota', () => {
    const cpu = path.join(root, 'cgroup', 'cpu');
    mkdirSync(cpu);
    writeFileSync(path.join(cpu, 'cpu.cfs_quota_us'), '400000\n');
    writeFileSync(path.join(cpu, 'cpu.cfs_period_us'), '100000\n');
    expect(jobs()).toBe('4');
  });

  it('accepts an explicit positive job count', () => {
    env.QORTAL_LINUX_BUILD_JOBS = '6';
    expect(jobs()).toBe('6');
  });

  it.each(['0', '-1', 'two', '1.5'])(
    'rejects an invalid override: %s',
    (value) => {
      env.QORTAL_LINUX_BUILD_JOBS = value;
      const result = spawnSync('bash', [script], { env, encoding: 'utf8' });
      expect(result.status).toBe(64);
      expect(result.stderr).toContain('must be a positive integer');
    }
  );
});

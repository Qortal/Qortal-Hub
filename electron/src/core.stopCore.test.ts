import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Nothing here runs a script or reaches a Core: child_process, fetch and
// /proc are all stand-ins.
const calls = vi.hoisted(() => ({ executed: [] as string[] }));

vi.mock('./setup', () => ({
  broadcastProgress: vi.fn(),
  // No folder chosen in Hub's Core setup.
  getSharedSettingsFilePath: vi.fn(async () => '/nonexistent/hub-test.json'),
}));
vi.mock('./logger', () => ({ error: vi.fn(), log: vi.fn(), warn: vi.fn() }));
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  type Callback = (error: Error | null, stdout: string, stderr: string) => void;
  const callbackOf = (args: unknown[]) =>
    args.find((arg) => typeof arg === 'function') as Callback;
  // pgrep sees a Core running; chmod does nothing.
  const exec = vi.fn((command: string, ...rest: unknown[]) => {
    callbackOf(rest)(
      null,
      command.includes('pgrep') ? '202 /usr/bin/java -jar qortal.jar\n' : '',
      ''
    );
  });
  // A stop script: noted, then failed, so stopCore returns at once.
  const execFile = vi.fn((file: string, ...rest: unknown[]) => {
    calls.executed.push(file);
    callbackOf(rest)(new Error('not run in this test'), '', '');
  });
  const spawn = vi.fn();
  return {
    ...real,
    default: { ...real, exec, execFile, spawn },
    exec,
    execFile,
    spawn,
  };
});

let root = '';
let testnet = '';
let coreDir = '';

/** This user's processes in /proc: pid → working folder. */
const fakeProc = (cores: Record<string, string>) => {
  const uid = process.getuid?.() ?? 0;
  const pidOf = (file: string) => {
    const [, proc, pid] = file.split('/');
    return proc === 'proc' && cores[pid] !== undefined ? pid : null;
  };
  const real = {
    readdir: fs.promises.readdir.bind(fs.promises),
    readFile: fs.promises.readFile.bind(fs.promises),
    readlink: fs.promises.readlink.bind(fs.promises),
    stat: fs.promises.stat.bind(fs.promises),
  };
  vi.spyOn(fs.promises, 'readdir').mockImplementation(((
    dir: string,
    ...rest: unknown[]
  ) =>
    dir === '/proc'
      ? Promise.resolve(Object.keys(cores))
      : (real.readdir as (...args: unknown[]) => unknown)(
          dir,
          ...rest
        )) as typeof fs.promises.readdir);
  vi.spyOn(fs.promises, 'readFile').mockImplementation(((
    file: string,
    ...rest: unknown[]
  ) =>
    pidOf(String(file)) && String(file).endsWith('/cmdline')
      ? Promise.resolve(Buffer.from('/usr/bin/java\0-jar\0qortal.jar\0'))
      : (real.readFile as (...args: unknown[]) => unknown)(
          file,
          ...rest
        )) as typeof fs.promises.readFile);
  vi.spyOn(fs.promises, 'stat').mockImplementation(((
    file: string,
    ...rest: unknown[]
  ) =>
    pidOf(String(file)) && String(file).split('/').length === 3
      ? Promise.resolve({ uid } as fs.Stats)
      : (real.stat as (...args: unknown[]) => unknown)(
          file,
          ...rest
        )) as typeof fs.promises.stat);
  vi.spyOn(fs.promises, 'readlink').mockImplementation(((
    file: string,
    ...rest: unknown[]
  ) => {
    const pid = pidOf(String(file));
    return pid && String(file).endsWith('/cwd')
      ? Promise.resolve(cores[pid])
      : (real.readlink as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.promises.readlink);
};

beforeEach(async () => {
  calls.executed.length = 0;
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-stop-core-'));
  testnet = path.join(root, 'qortal-testnet');
  coreDir = path.join(root, 'qortal');
  for (const dir of [testnet, coreDir]) {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'stop.sh'), '#!/bin/sh\n');
  }
  await fs.promises.writeFile(
    path.join(testnet, 'settings.json'),
    '{ "isTestNet": true }'
  );
  await fs.promises.writeFile(path.join(coreDir, 'settings.json'), '{}');
  // A Core that wants the key for everything, /admin/settings too.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"error":4}', { status: 403 }))
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await fs.promises.rm(root, { force: true, recursive: true });
});

describe.skipIf(process.platform !== 'linux')('stopping the local Core', () => {
  it("runs the stop script of the Core Hub talks to, not a testnet Core's listed first", async () => {
    // A testnet Core started first, then the Core on Hub's port.
    fakeProc({ '201': testnet, '202': coreDir });
    const { stopCore } = await import('./core');

    expect(await stopCore()).toBe(false);
    expect(calls.executed).toEqual([path.join(coreDir, 'stop.sh')]);
  });

  it('makes the stop script executable without a shell', async () => {
    const stopScript = path.join(coreDir, 'stop.sh');
    await fs.promises.chmod(stopScript, 0o640);
    fakeProc({ '202': coreDir });
    const { stopCore } = await import('./core');
    const { exec } = await import('child_process');

    await stopCore();
    expect((await fs.promises.stat(stopScript)).mode & 0o777).toBe(0o751);
    expect(
      vi
        .mocked(exec)
        .mock.calls.some(([command]) => String(command).includes('chmod'))
    ).toBe(false);
  });
});

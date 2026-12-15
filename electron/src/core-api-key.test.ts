import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  coreApiPort,
  coreCommandLine,
  coreFolders,
  type CoreKeyDeps,
  findCoreApiKey,
  findRunningCoresLinux,
  findRunningCoresMac,
  keyFolderOf,
  oneAtATime,
  parseCoreSettings,
  resetCoreApiKey,
  type RunningCore,
} from './core-api-key';

const CORE_URL = 'http://127.0.0.1:12391';
let root = '';

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-core-apikey-'));
});

afterEach(async () => {
  await fs.promises.rm(root, { force: true, recursive: true });
});

/** A folder under this test's own folder. */
const folder = async (...parts: string[]) => {
  const dir = path.join(root, ...parts);
  await fs.promises.mkdir(dir, { recursive: true });
  return dir;
};
const keyFile = (dir: string) => path.join(dir, 'apikey.txt');
const write = (file: string, text: string) => fs.promises.writeFile(file, text);
const read = (file: string) => fs.promises.readFile(file, 'utf8');

type CoreRequest = { init?: RequestInit; path: string; url: string };

/**
 * A Core's API as it treats its key: it holds the key it read from its key
 * folder, checks keys against that, makes a new key without one only while
 * its key file is gone (Core's AdminResource), and answers /admin/settings
 * only when `settings` is 'open', as Cores so far do. With `bypass`
 * (localAuthBypassEnabled) it lets every request from this PC through.
 */
const fakeCore = ({
  bypass = false,
  keyFolder,
  key,
  settings = 'locked',
}: {
  bypass?: boolean;
  keyFolder: string;
  key: string | null;
  settings?: 'open' | 'locked';
}) => {
  const state = { key, made: 0, requests: [] as CoreRequest[] };
  const refuse = () => new Response('{"error":4}', { status: 403 });
  const fetchMock = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const { pathname } = new URL(url);
      state.requests.push({ init, path: pathname, url });
      // As fetch does, this throws for a key no header can carry.
      const given = new Headers(init?.headers).get('X-API-KEY');
      const allowed = bypass || (given !== null && given === state.key);
      if (pathname === '/admin/apikey/test')
        return allowed ? new Response('true') : refuse();
      if (pathname === '/admin/settings')
        return settings === 'open' || bypass
          ? Response.json({ apiKeyPath: keyFolder })
          : refuse();
      if (pathname === '/admin/apikey/generate' && init?.method === 'POST') {
        if (state.key !== null && fs.existsSync(keyFile(keyFolder)) && !allowed)
          return refuse();
        state.made += 1;
        state.key = `made-key-${state.made}`;
        // Core writes the file as its owner, whatever Hub may do with it.
        await fs.promises.rm(keyFile(keyFolder), { force: true });
        await write(keyFile(keyFolder), state.key);
        return new Response(state.key);
      }
      return new Response('', { status: 404 });
    }
  );
  return { fetch: fetchMock as unknown as typeof fetch, fetchMock, state };
};

const deps = (
  core: { fetch: typeof fetch },
  {
    known = [],
    running = [],
  }: { known?: string[]; running?: RunningCore[] } = {}
): CoreKeyDeps => ({
  coreUrl: CORE_URL,
  fetch: core.fetch,
  knownFolders: async () => known,
  runningCores: async () => running,
});

const inFolder = (dir: string) => ({ folder: dir, state: 'folder' });

const runningIn = (cwd: string): RunningCore => ({
  cwd,
  jar: 'qortal.jar',
  settingsArg: null,
});

describe("Core's settings file", () => {
  it('reads it as Core does: # comments and a comma before a closing bracket', () => {
    expect(
      parseCoreSettings(
        '{\n  # keys apart\n  "apiKeyPath": "/keys",\n  "listenPort": 12392,\n}\n'
      )
    ).toEqual({ apiKeyPath: '/keys', listenPort: 12392 });
    // As Windows editors can save it.
    expect(parseCoreSettings('\uFEFF{ "apiKeyPath": "/keys" }')).toEqual({
      apiKeyPath: '/keys',
    });
    expect(parseCoreSettings('[1, 2]')).toBeNull();
    expect(parseCoreSettings('not json')).toBeNull();
  });

  it("keeps the key in Core's own folder by default", async () => {
    const core = await folder('core');
    expect(await keyFolderOf({ dir: core })).toEqual(inFolder(core));
    await write(path.join(core, 'settings.json'), '{ "listenPort": 1 }');
    expect(await keyFolderOf({ dir: core })).toEqual(inFolder(core));
  });

  it('tells settings it can’t read from no settings, and guesses no folder', async () => {
    const core = await folder('core');
    const settings = path.join(core, 'settings.json');
    await write(settings, '{ "apiKeyPath": "keys" ');
    expect(await keyFolderOf({ dir: core })).toEqual({
      code: 'not JSON',
      file: settings,
      state: 'unreadable',
    });
    // A folder where the file should be: Hub can't read it, it isn't gone.
    await fs.promises.rm(settings);
    await fs.promises.mkdir(settings);
    expect(await keyFolderOf({ dir: core })).toEqual({
      code: 'EISDIR',
      file: settings,
      state: 'unreadable',
    });
  });

  it("finds a relative apiKeyPath from Core's folder, not Hub's", async () => {
    const core = await folder('core');
    await write(path.join(core, 'settings.json'), '{ "apiKeyPath": "keys" }');
    expect(await keyFolderOf({ dir: core })).toEqual(
      inFolder(path.join(core, 'keys'))
    );
  });

  it('reads the settings file named on the command line instead', async () => {
    const core = await folder('core');
    const conf = await folder('conf');
    const keys = await folder('keys');
    await write(path.join(core, 'settings.json'), '{}');
    await write(
      path.join(conf, 'custom.json'),
      JSON.stringify({ apiKeyPath: keys })
    );
    expect(
      await keyFolderOf({
        dir: core,
        settingsFile: path.join(conf, 'custom.json'),
      })
    ).toEqual(inFolder(keys));
  });

  it("follows userPath to the settings Core's Windows installer moves to AppData", async () => {
    const programFiles = await folder('Program Files', 'Qortal');
    const appData = await folder('AppData', 'Local', 'Qortal');
    // Core reads the next file in place of this one, apiKeyPath and all.
    await write(
      path.join(programFiles, 'settings.json'),
      JSON.stringify({ apiKeyPath: '/not-used', userPath: appData + path.sep })
    );
    await write(
      path.join(appData, 'settings.json'),
      JSON.stringify({ repositoryPath: path.join(appData, 'db') })
    );
    expect(await keyFolderOf({ dir: programFiles })).toEqual(
      inFolder(programFiles)
    );

    await write(
      path.join(appData, 'settings.json'),
      JSON.stringify({ apiKeyPath: path.join(appData, 'keys') })
    );
    expect(await keyFolderOf({ dir: programFiles })).toEqual(
      inFolder(path.join(appData, 'keys'))
    );
  });

  it('stops at settings files that name each other, as settings it can’t read', async () => {
    const one = await folder('one');
    const two = await folder('two');
    await write(
      path.join(one, 'settings.json'),
      JSON.stringify({ userPath: two })
    );
    await write(
      path.join(two, 'settings.json'),
      JSON.stringify({ userPath: one })
    );
    expect(await keyFolderOf({ dir: one })).toMatchObject({
      code: 'userPath loop',
      state: 'unreadable',
    });
  });
});

describe("the running Core's folder", () => {
  it('recognises a Core command line, and the settings file after the jar', () => {
    expect(
      coreCommandLine(['java', '-Xss1024k', '-jar', 'qortal.jar'])
    ).toEqual({ jar: 'qortal.jar', settingsArg: null });
    expect(
      coreCommandLine([
        '/opt/jdk-17.0.2/bin/java',
        '-jar',
        '/opt/qortal/qortal.jar',
        '/opt/qortal/settings.json',
      ])
    ).toEqual({
      jar: '/opt/qortal/qortal.jar',
      settingsArg: '/opt/qortal/settings.json',
    });
    expect(coreCommandLine(['java', '-jar', 'other.jar'])).toBeNull();
    expect(coreCommandLine(['bash', '-c', 'java -jar qortal.jar'])).toBeNull();
    expect(coreCommandLine(['less', '-jar', 'qortal.jar'])).toBeNull();
    expect(coreCommandLine(['java', 'qortal.jar'])).toBeNull();
  });

  it("finds this user's Core in /proc, with its working folder", async () => {
    const proc = await folder('proc');
    const core = await folder('home', 'qortal');
    const processWith = async (pid: string, args: string[], cwd?: string) => {
      const dir = await folder('proc', pid);
      await write(path.join(dir, 'cmdline'), `${args.join('\0')}\0`);
      if (cwd) await fs.promises.symlink(cwd, path.join(dir, 'cwd'));
    };
    await processWith('101', ['java', '-Xss1024k', '-jar', 'qortal.jar'], core);
    await processWith('102', ['java', '-jar', 'other.jar'], core);
    await processWith('103', ['bash', '-c', 'java -jar qortal.jar']);
    await folder('proc', 'self');
    const uid = process.getuid?.() ?? 0;

    expect(await findRunningCoresLinux(proc, uid)).toEqual([
      { cwd: core, jar: 'qortal.jar', settingsArg: null },
    ]);
    // Another user's Core: its folders are theirs.
    expect(await findRunningCoresLinux(proc, uid + 1)).toEqual([]);
  });

  it("finds this user's Core on macOS from ps, with its folder from lsof", async () => {
    const run = vi.fn<(file: string, args: string[]) => Promise<string>>(
      async (file) => {
        if (file === 'ps')
          return [
            '  101   501 /usr/bin/java -jar /Users/user/qortal/qortal.jar /Users/user/qortal/settings.json',
            '  102   502 java -jar qortal.jar',
            '  103   501 /bin/zsh',
          ].join('\n');
        if (file === 'lsof') return 'p101\nfcwd\nn/Users/user/qortal\n';
        return '';
      }
    );
    expect(await findRunningCoresMac(run, 501)).toEqual([
      {
        cwd: '/Users/user/qortal',
        jar: '/Users/user/qortal/qortal.jar',
        settingsArg: '/Users/user/qortal/settings.json',
      },
    ]);
    expect(run).toHaveBeenCalledWith('lsof', [
      '-a',
      '-p',
      '101',
      '-d',
      'cwd',
      '-Fn',
    ]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('lists the running Cores first, then the folders Hub knows, each once', async () => {
    const running = await folder('running');
    const known = await folder('known');
    const jarOnly = await folder('jar-only');
    expect(
      await coreFolders({
        coreUrl: CORE_URL,
        knownFolders: async () => [known, `${running}${path.sep}`],
        runningCores: async () => [
          runningIn(running),
          // No working folder shown: the jar's folder is the best guess.
          {
            cwd: null,
            jar: path.join(jarOnly, 'qortal.jar'),
            settingsArg: null,
          },
          // Nor a full jar path: nothing to go on.
          { cwd: null, jar: 'qortal.jar', settingsArg: null },
        ],
      })
    ).toEqual([
      { dir: running, running: true, settingsFile: null },
      { dir: jarOnly, running: true, settingsFile: null },
      { dir: known, settingsFile: null },
    ]);
  });

  it('still lists the folders Hub knows when the processes can’t be read', async () => {
    const known = await folder('known');
    expect(
      await coreFolders({
        coreUrl: CORE_URL,
        knownFolders: async () => [known],
        runningCores: async () => {
          throw new Error('ps failed');
        },
      })
    ).toEqual([{ dir: known, settingsFile: null }]);
  });

  it("picks Core's API port from its settings, as Core does", () => {
    expect(coreApiPort({})).toBe(12391);
    expect(coreApiPort({ isTestNet: true })).toBe(62391);
    expect(coreApiPort({ apiPort: 12391, isTestNet: true })).toBe(12391);
    expect(coreApiPort({ apiPort: '22391' })).toBe(22391);
    expect(coreApiPort({ apiPort: 'none' })).toBeNull();
  });

  it("leaves out another Core's folder, such as a testnet Core's, by the API port its settings give", async () => {
    const testnet = await folder('qortal-testnet');
    const other = await folder('other-port');
    const core = await folder('core');
    const fresh = await folder('fresh');
    await write(path.join(testnet, 'settings.json'), '{ "isTestNet": true }');
    await write(path.join(other, 'settings.json'), '{ "apiPort": 22391 }');
    await write(
      path.join(core, 'settings.json'),
      '{ "apiPort": 12391, "isTestNet": true }'
    );
    expect(
      await coreFolders({
        coreUrl: CORE_URL,
        // No settings yet: nothing tells it's another Core's.
        knownFolders: async () => [fresh, testnet],
        runningCores: async () => [
          runningIn(testnet),
          runningIn(other),
          runningIn(core),
        ],
      })
    ).toEqual([
      { dir: core, running: true, settingsFile: null },
      { dir: fresh, settingsFile: null },
    ]);
  });
});

describe('finding the API key of the Core on this PC', () => {
  it("finds the key in the running Core's folder when Core wants a key for its settings", async () => {
    const coreDir = await folder('my-core');
    await write(keyFile(coreDir), 'CoreKey9xQ2wE\n');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: coreDir });

    expect(
      await findCoreApiKey(
        deps(core, {
          known: [await folder('qortal')],
          running: [runningIn(coreDir)],
        })
      )
    ).toBe('CoreKey9xQ2wE');
  });

  it("finds it in a folder Hub's Core setup knows", async () => {
    const coreDir = await folder('qortal');
    await write(keyFile(coreDir), 'CoreKey9xQ2wE');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: coreDir });

    expect(await findCoreApiKey(deps(core, { known: [coreDir] }))).toBe(
      'CoreKey9xQ2wE'
    );
  });

  it('follows apiKeyPath in the settings Core runs with', async () => {
    const coreDir = await folder('core');
    const keys = await folder('core', 'keys');
    await write(
      path.join(coreDir, 'settings.json'),
      '{\n  # keys apart\n  "apiKeyPath": "keys",\n}\n'
    );
    await write(keyFile(keys), 'CoreKey9xQ2wE');
    // A leftover Core doesn't read, as it reads the folder its settings name.
    await write(keyFile(coreDir), 'OldKey7pL4zR');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: keys });

    expect(
      await findCoreApiKey(deps(core, { running: [runningIn(coreDir)] }))
    ).toBe('CoreKey9xQ2wE');
  });

  it('skips a key file Core refuses for one it takes, and leaves it as it is', async () => {
    const old = await folder('old-core');
    const real = await folder('real-core');
    await write(keyFile(old), 'OldKey7pL4zR');
    await write(keyFile(real), 'CoreKey9xQ2wE');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: real });

    expect(await findCoreApiKey(deps(core, { known: [old, real] }))).toBe(
      'CoreKey9xQ2wE'
    );
    expect(await read(keyFile(old))).toBe('OldKey7pL4zR');
  });

  it('asks /admin/settings last, where Core still answers it without a key', async () => {
    const known = await folder('qortal');
    const elsewhere = await folder('elsewhere');
    await write(keyFile(known), 'OldKey7pL4zR');
    await write(keyFile(elsewhere), 'CoreKey9xQ2wE');
    const core = fakeCore({
      key: 'CoreKey9xQ2wE',
      keyFolder: elsewhere,
      settings: 'open',
    });

    expect(await findCoreApiKey(deps(core, { known: [known] }))).toBe(
      'CoreKey9xQ2wE'
    );
    expect(core.state.requests.map((request) => request.path)).toEqual([
      '/admin/apikey/test',
      '/admin/settings',
      '/admin/apikey/test',
    ]);
  });

  it('has Core make a key in its own folder when it has none', async () => {
    const coreDir = await folder('core');
    const core = fakeCore({ key: null, keyFolder: coreDir });

    const key = await findCoreApiKey(
      deps(core, { running: [runningIn(coreDir)] })
    );
    expect(key).toBe('made-key-1');
    expect(await read(keyFile(coreDir))).toBe(key);
  });

  it('removes an empty key file, which stops Core making a key', async () => {
    const coreDir = await folder('core');
    await write(keyFile(coreDir), '\n');
    const core = fakeCore({ key: '', keyFolder: coreDir });

    expect(
      await findCoreApiKey(deps(core, { running: [runningIn(coreDir)] }))
    ).toBe('made-key-1');
  });

  it('takes a key Core can’t be asked about yet, without asking for another', async () => {
    const coreDir = await folder('core');
    await write(keyFile(coreDir), 'CoreKey9xQ2wE');
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });

    expect(
      await findCoreApiKey(
        deps(
          { fetch: fetchMock as unknown as typeof fetch },
          { running: [runningIn(coreDir)] }
        )
      )
    ).toBe('CoreKey9xQ2wE');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the key to Core in a header only, and never on through a redirect', async () => {
    const coreDir = await folder('core');
    await write(keyFile(coreDir), 'CoreKey9xQ2wE');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: coreDir });

    await findCoreApiKey(deps(core, { running: [runningIn(coreDir)] }));
    const [test] = core.state.requests;
    expect(test.url).toBe(`${CORE_URL}/admin/apikey/test`);
    expect(new Headers(test.init?.headers).get('X-API-KEY')).toBe(
      'CoreKey9xQ2wE'
    );
    expect(test.init?.redirect).toBe('error');
  });

  it('says where it looked when there is no key, and leaves the key files', async () => {
    const known = await folder('qortal');
    const hidden = await folder('hidden-core');
    await write(keyFile(known), 'OldKey7pL4zR');
    await write(keyFile(hidden), 'CoreKey9xQ2wE');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: hidden });

    const failure = await findCoreApiKey(deps(core, { known: [known] })).then(
      () => null,
      (error: Error) => error
    );
    expect(failure?.message).toContain(
      `Looked in: ${keyFile(known)} (refused by Core)`
    );
    // Neither folder is known to be a Core's: the one Hub knows holds no
    // Core, and the Core runs where Hub can't see. No new key is asked for:
    // it could replace the key that Core holds.
    expect(failure?.message).toContain(
      'No new key asked for: Hub found no folder a Core runs from.'
    );
    expect(core.state.made).toBe(0);
    expect(failure?.message).not.toContain('OldKey7pL4zR');
    expect(failure?.message).not.toContain('CoreKey9xQ2wE');
    expect(await read(keyFile(known))).toBe('OldKey7pL4zR');
    expect(await read(keyFile(hidden))).toBe('CoreKey9xQ2wE');
  });

  it('says why Core made no new key, in a folder that holds a Core', async () => {
    const known = await folder('qortal');
    await write(path.join(known, 'qortal.jar'), '');
    await write(keyFile(known), 'OldKey7pL4zR');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: known });

    await expect(
      findCoreApiKey(deps(core, { known: [known] }))
    ).rejects.toThrow('Core made no new key (HTTP 403)');
    expect(await read(keyFile(known))).toBe('OldKey7pL4zR');
  });

  it('asks Core for no new key while no folder it looked in holds a Core', async () => {
    // Core runs where Hub can't see (on Windows Hub looks at no processes:
    // an install folder not chosen in Hub), with its default settings and
    // localAuthBypassEnabled on. Hub's default folder holds no Core.
    const hidden = await folder('custom-core');
    await write(keyFile(hidden), 'CoreKey9xQ2wE');
    const core = fakeCore({
      bypass: true,
      key: 'CoreKey9xQ2wE',
      keyFolder: hidden,
    });
    // An empty apiKeyPath (Core's default before v5.0.5; since then it is
    // Core's own folder): it names no folder Hub can use.
    const defaultKeyPath = (async (input, init) =>
      new URL(String(input)).pathname === '/admin/settings'
        ? Response.json({ apiKeyPath: '' })
        : core.fetch(input, init)) as typeof fetch;

    await expect(
      findCoreApiKey(
        deps({ fetch: defaultKeyPath }, { known: [path.join(root, 'qortal')] })
      )
    ).rejects.toThrow('Hub found no folder a Core runs from');
    expect(core.state.made).toBe(0);
    expect(core.state.key).toBe('CoreKey9xQ2wE');
  });

  it('has Core make a key in a folder Hub knows that holds a Core', async () => {
    const known = await folder('qortal');
    await write(path.join(known, 'qortal.jar'), '');
    const core = fakeCore({ key: null, keyFolder: known });

    expect(await findCoreApiKey(deps(core, { known: [known] }))).toBe(
      'made-key-1'
    );
  });

  it('skips a key file no request can carry, and leaves it', async () => {
    const coreDir = await folder('core');
    // Edited by hand: a new key, with the old one left on a second line.
    // Core takes the whole file as its key.
    const twoLines = 'NewKey8hT3wQ\nOldKey7pL4zR';
    await write(keyFile(coreDir), twoLines);
    const core = fakeCore({ key: twoLines, keyFolder: coreDir });

    await expect(
      findCoreApiKey(deps(core, { running: [runningIn(coreDir)] }))
    ).rejects.toThrow(`${keyFile(coreDir)} (unusable)`);
    expect(await read(keyFile(coreDir))).toBe(twoLines);
  });

  it('asks Core for no new key while settings Hub can’t read may name its key folder', async () => {
    // Core runs with a custom apiKeyPath in settings Hub can't parse, with
    // localAuthBypassEnabled, and doesn't name the folder in /admin/settings.
    const coreDir = await folder('core');
    const keys = await folder('keys');
    const settings = path.join(coreDir, 'settings.json');
    await write(settings, `{ "apiKeyPath": ${JSON.stringify(keys)} `);
    await write(keyFile(keys), 'CoreKey9xQ2wE');
    // A key file of another Core in the folder Hub used to guess.
    await write(keyFile(coreDir), 'OldKey7pL4zR');
    const core = fakeCore({
      bypass: true,
      key: 'CoreKey9xQ2wE',
      keyFolder: keys,
    });
    const settingsLocked = (async (input, init) =>
      new URL(String(input)).pathname === '/admin/settings'
        ? new Response('{"error":4}', { status: 403 })
        : core.fetch(input, init)) as typeof fetch;

    await expect(
      findCoreApiKey(
        deps({ fetch: settingsLocked }, { running: [runningIn(coreDir)] })
      )
    ).rejects.toThrow(
      `Hub can't read Core's settings in ${settings} (not JSON)`
    );
    expect(core.state.made).toBe(0);
    expect(core.state.key).toBe('CoreKey9xQ2wE');
    // The guessed folder's key wasn't tried either.
    expect(core.state.requests.map((request) => request.path)).toEqual([]);
  });

  it('asks Core for a new key when Core names its key folder, whatever settings Hub can’t read', async () => {
    const coreDir = await folder('core');
    const keys = await folder('keys');
    await write(path.join(coreDir, 'settings.json'), 'not json');
    const core = fakeCore({ key: null, keyFolder: keys, settings: 'open' });

    expect(
      await findCoreApiKey(deps(core, { running: [runningIn(coreDir)] }))
    ).toBe('made-key-1');
    expect(await read(keyFile(keys))).toBe('made-key-1');
  });

  it.skipIf(process.getuid?.() === 0)(
    'asks Core for no new key while a key file Hub can’t read is there',
    async () => {
      // Core runs as another user, with localAuthBypassEnabled: it would
      // make a new key for any request, in place of the one it has.
      const coreDir = await folder('service-core');
      await write(keyFile(coreDir), 'CoreKey9xQ2wE');
      await fs.promises.chmod(keyFile(coreDir), 0o000);
      const core = fakeCore({
        bypass: true,
        key: 'CoreKey9xQ2wE',
        keyFolder: coreDir,
      });

      await expect(findCoreApiKey(deps(core))).rejects.toThrow(
        `${keyFile(coreDir)} (EACCES)`
      );
      expect(core.state.requests.map((request) => request.path)).toEqual([
        '/admin/settings',
      ]);
      expect(core.state.key).toBe('CoreKey9xQ2wE');
    }
  );
});

describe('resetting the API key of the Core on this PC', () => {
  it('removes the key file Core refuses, and Core makes a new key there', async () => {
    const coreDir = await folder('core');
    // Changed after Core read it: Core still holds the key it read.
    await write(keyFile(coreDir), 'ChangedKey3mN');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: coreDir });

    const key = await resetCoreApiKey(
      deps(core, { running: [runningIn(coreDir)] })
    );
    expect(key).toBe('made-key-1');
    expect(await read(keyFile(coreDir))).toBe(key);
  });

  it('removes nothing when Core makes a key without one', async () => {
    const coreDir = await folder('core');
    const known = await folder('qortal');
    // Another Core's key file, in a folder Hub's Core setup knows.
    await write(keyFile(known), 'OldKey7pL4zR');
    const core = fakeCore({ key: null, keyFolder: coreDir });

    const key = await resetCoreApiKey(
      deps(core, { known: [known], running: [runningIn(coreDir)] })
    );
    expect(key).toBe('made-key-1');
    expect(await read(keyFile(coreDir))).toBe(key);
    expect(await read(keyFile(known))).toBe('OldKey7pL4zR');
  });

  it('keeps a key file whose key Core takes', async () => {
    const coreDir = await folder('core');
    await write(keyFile(coreDir), 'CoreKey9xQ2wE');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: coreDir });

    expect(
      await resetCoreApiKey(deps(core, { running: [runningIn(coreDir)] }))
    ).toBe('CoreKey9xQ2wE');
    expect(core.state.made).toBe(0);
    expect(await read(keyFile(coreDir))).toBe('CoreKey9xQ2wE');
  });

  it('touches only the folder Core names, where it still says', async () => {
    const known = await folder('qortal');
    const coreDir = await folder('core');
    await write(keyFile(known), 'OldKey7pL4zR');
    await write(keyFile(coreDir), 'ChangedKey3mN');
    const core = fakeCore({
      key: 'CoreKey9xQ2wE',
      keyFolder: coreDir,
      settings: 'open',
    });

    expect(await resetCoreApiKey(deps(core, { known: [known] }))).toBe(
      'made-key-1'
    );
    expect(await read(keyFile(known))).toBe('OldKey7pL4zR');
  });

  it('removes nothing while Core doesn’t answer', async () => {
    const coreDir = await folder('core');
    const known = await folder('qortal');
    await write(keyFile(coreDir), '');
    await write(keyFile(known), 'CoreKey9xQ2wE');
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });

    await expect(
      resetCoreApiKey(
        deps(
          { fetch: fetchMock as unknown as typeof fetch },
          { known: [known], running: [runningIn(coreDir)] }
        )
      )
    ).rejects.toThrow("Core didn't answer");
    expect(await read(keyFile(coreDir))).toBe('');
    expect(await read(keyFile(known))).toBe('CoreKey9xQ2wE');
  });

  it('removes nothing while Core doesn’t answer about the key', async () => {
    const coreDir = await folder('core');
    await write(keyFile(coreDir), 'ChangedKey3mN');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: coreDir });
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith('/admin/apikey/test'))
          throw new TypeError('fetch failed');
        return core.fetch(input, init);
      }
    );

    await expect(
      resetCoreApiKey(
        deps(
          { fetch: fetchMock as unknown as typeof fetch },
          { running: [runningIn(coreDir)] }
        )
      )
    ).rejects.toThrow("Core didn't answer about the key");
    expect(await read(keyFile(coreDir))).toBe('ChangedKey3mN');
    expect(core.state.made).toBe(0);
  });

  it('fails when Core makes no new key', async () => {
    const hidden = await folder('hidden-core');
    await write(keyFile(hidden), 'CoreKey9xQ2wE');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: hidden });

    await expect(
      resetCoreApiKey(deps(core, { known: [await folder('qortal')] }))
    ).rejects.toThrow('Core made no new key (HTTP 403)');
    expect(await read(keyFile(hidden))).toBe('CoreKey9xQ2wE');
  });

  it("leaves another running Core's key file alone, such as a testnet Core's", async () => {
    // A testnet Core started first, then the Core Hub talks to.
    const testnet = await folder('qortal-testnet');
    const coreDir = await folder('core');
    await write(path.join(testnet, 'settings.json'), '{ "isTestNet": true }');
    await write(path.join(coreDir, 'settings.json'), '{}');
    await write(keyFile(testnet), 'TestnetKey5aB');
    // Changed after Core read it: Core still holds the key it read.
    await write(keyFile(coreDir), 'ChangedKey3mN');
    const core = fakeCore({ key: 'CoreKey9xQ2wE', keyFolder: coreDir });
    const both = deps(core, {
      running: [runningIn(testnet), runningIn(coreDir)],
    });

    await expect(findCoreApiKey(both)).rejects.toThrow('No API key');
    expect(await resetCoreApiKey(both)).toBe('made-key-1');
    expect(await read(keyFile(coreDir))).toBe('made-key-1');
    expect(await read(keyFile(testnet))).toBe('TestnetKey5aB');
  });

  it('replaces a key file no request can carry', async () => {
    const coreDir = await folder('core');
    const twoLines = 'NewKey8hT3wQ\nOldKey7pL4zR';
    await write(keyFile(coreDir), twoLines);
    const core = fakeCore({ key: twoLines, keyFolder: coreDir });

    expect(
      await resetCoreApiKey(deps(core, { running: [runningIn(coreDir)] }))
    ).toBe('made-key-1');
    expect(await read(keyFile(coreDir))).toBe('made-key-1');
  });
});

describe('one at a time', () => {
  it('gives a call made while the task runs that run’s answer, then runs it again', async () => {
    const finishers: Array<(value: string) => void> = [];
    const task = vi.fn(
      () => new Promise<string>((resolve) => finishers.push(resolve))
    );
    const run = oneAtATime(task);

    const first = run();
    const second = run();
    expect(task).toHaveBeenCalledTimes(1);
    finishers[0]('done');
    expect(await first).toBe('done');
    expect(await second).toBe('done');

    void run();
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('runs again after a failure', async () => {
    const task = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('no'))
      .mockResolvedValueOnce('yes');
    const run = oneAtATime(task);

    await expect(run()).rejects.toThrow('no');
    expect(await run()).toBe('yes');
  });
});

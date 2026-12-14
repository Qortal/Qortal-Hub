import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * How Hub finds the API key of the Core on this PC.
 *
 * Core keeps its key in `apikey.txt`, in the folder its `apiKeyPath` setting
 * names: by default the folder Core runs from (Java's `user.dir`). Hub used
 * to read that setting from `GET /admin/settings`, which Cores so far answer
 * without a key. A Core that asks for the key there too (Core PR #393, since
 * reverted) left Hub with no way to its key, so Hub now reads Core's own
 * files: the running Core's folder and the settings file it started with,
 * then the folders Hub's Core setup knows. Core checks each key Hub finds
 * before Hub uses it, and `/admin/settings` is asked last, for the Cores
 * that still answer it.
 */

const KEY_FILE = 'apikey.txt';
const CORE_JAR = 'qortal.jar';
const SETTINGS_FILE = 'settings.json';
/** How long Hub waits for Core to answer one request about its key. */
const ASK_TIMEOUT_MS = 10_000;
/** How many settings files, each naming the next one's folder, Hub follows. */
const MAX_SETTINGS_FILES = 8;
/** Core's API port when its settings name none (Core's Settings). */
const MAINNET_API_PORT = 12391;
const TESTNET_API_PORT = 62391;

/** A folder a Core on this PC may run from. */
export type CoreFolder = {
  /** Core's working folder: its key is there unless its settings say. */
  dir: string;
  /** Its settings file as Core was given it; `settings.json` when null. */
  settingsFile?: string | null;
  /** A Core this user runs works in it (seen in its process). */
  running?: boolean;
};

/** A Core process on this PC, as far as it tells where its files are. */
export type RunningCore = {
  /** Its working folder, when the system shows it. */
  cwd: string | null;
  /** The jar its command line runs, maybe relative to `cwd`. */
  jar: string;
  /** What follows the jar on its command line: Core's settings file. */
  settingsArg: string | null;
};

export type CoreKeyDeps = {
  /** Core's API on this PC. */
  coreUrl: string;
  /** The folders Hub's Core setup knows, the likeliest first. */
  knownFolders: () => Promise<string[]>;
  /** The Cores this user runs on this PC; by default from its processes. */
  runningCores?: () => Promise<RunningCore[]>;
  fetch?: typeof fetch;
};

/** What Core says of a key: only its own refusal is a no. */
export type CoreKeyAnswer = 'yes' | 'no' | 'no-answer';

/**
 * Runs a task one at a time: a call while it runs gets that run's answer,
 * and the next call after it settles runs it again.
 */
export const oneAtATime = <T>(task: () => Promise<T>): (() => Promise<T>) => {
  let running: Promise<T> | null = null;
  return () => {
    running ??= task().finally(() => {
      running = null;
    });
    return running;
  };
};

const errorCode = (error: unknown): string =>
  (error as NodeJS.ErrnoException)?.code ?? String(error);

const isMissing = (error: unknown) =>
  ['ENOENT', 'ENOTDIR'].includes(errorCode(error));

/**
 * Core's settings file as Core reads it, which is looser than JSON: a line
 * starting with `#` is a comment, and a comma may come before a closing `}`
 * or `]`. Null when it isn't an object.
 */
export const parseCoreSettings = (
  raw: string
): Record<string, unknown> | null => {
  const json = raw
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
    .replace(/,(?=\s*[}\]])/g, '');
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

/**
 * What Hub read of a Core's settings: the settings, no file (no Core starts
 * with a settings file that isn't there), or a file Hub can't read or parse,
 * whose settings may still be the ones a Core runs with.
 */
export type CoreSettingsRead =
  | { state: 'read'; settings: Record<string, unknown> }
  | { state: 'missing' }
  | { state: 'unreadable'; file: string; code: string };

/**
 * The settings a Core in this folder runs with, read as Core reads them: the
 * file it was started with, then, while a file names a `userPath`, the same
 * file name in that folder in its place (Core's Windows installer moves its
 * settings to the user's AppData this way).
 */
export const readCoreSettings = async (
  folder: CoreFolder
): Promise<CoreSettingsRead> => {
  const name = folder.settingsFile || SETTINGS_FILE;
  let file = path.resolve(folder.dir, name);
  const seen = new Set<string>();
  while (seen.size < MAX_SETTINGS_FILES && !seen.has(file)) {
    seen.add(file);
    let raw: string;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return { state: 'missing' };
      return { code: errorCode(error), file, state: 'unreadable' };
    }
    const settings = parseCoreSettings(raw);
    if (!settings) return { code: 'not JSON', file, state: 'unreadable' };
    const userPath = settings.userPath;
    if (typeof userPath !== 'string' || !userPath)
      return { settings, state: 'read' };
    // Core joins the two as they are, even when the file name is a full path.
    file = path.resolve(folder.dir, path.join(userPath, name));
  }
  // Files that name each other, or too many in a row: which one Core ends
  // with can't be told.
  return { code: 'userPath loop', file, state: 'unreadable' };
};

/**
 * The folder a Core in this folder keeps its key in: its `apiKeyPath`
 * setting (from Core's own folder when relative), else the folder itself.
 * Unreadable when Hub can't read the settings: the key may be anywhere.
 */
export const keyFolderOf = async (
  folder: CoreFolder
): Promise<
  | { state: 'folder'; folder: string }
  | Extract<CoreSettingsRead, { state: 'unreadable' }>
> => {
  const read = await readCoreSettings(folder);
  if (read.state === 'unreadable') return read;
  const setting = read.state === 'read' ? read.settings.apiKeyPath : undefined;
  return {
    folder:
      typeof setting === 'string' && setting.trim()
        ? path.resolve(folder.dir, setting.trim())
        : path.resolve(folder.dir),
    state: 'folder',
  };
};

/**
 * The port Core's API listens on with these settings, picked as Core picks
 * it: `apiPort`, else testnet's or mainnet's port. Null when `apiPort` isn't
 * a port.
 */
export const coreApiPort = (
  settings: Record<string, unknown>
): number | null => {
  const { apiPort, isTestNet } = settings;
  if (apiPort === undefined || apiPort === null)
    return isTestNet === true || isTestNet === 'true'
      ? TESTNET_API_PORT
      : MAINNET_API_PORT;
  const port =
    typeof apiPort === 'number' || typeof apiPort === 'string'
      ? Number(apiPort)
      : NaN;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
};

/** The port in a URL; null for none or a URL that isn't one. */
const portOf = (url: string): number | null => {
  try {
    return Number(new URL(url).port) || null;
  } catch {
    return null;
  }
};

/**
 * The `-jar …qortal.jar` part of a Java command line, and the settings file
 * after it. Null for any other command line.
 */
export const coreCommandLine = (
  args: string[]
): Omit<RunningCore, 'cwd'> | null => {
  if (!args.length || !/^javaw?(\.exe)?$/i.test(path.basename(args[0])))
    return null;
  const at = args.indexOf('-jar') + 1;
  if (at < 1 || !/(^|[\\/])qortal\.jar$/i.test(args[at] ?? '')) return null;
  return { jar: args[at], settingsArg: args[at + 1] ?? null };
};

/**
 * The Cores this user runs, from Linux's /proc: their exact command lines and
 * working folders. Another user's Core is left out: its folders are theirs.
 */
export const findRunningCoresLinux = async (
  proc = '/proc',
  uid = process.getuid?.()
): Promise<RunningCore[]> => {
  const found: RunningCore[] = [];
  const pids = await fs.promises.readdir(proc).catch(() => [] as string[]);
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    const dir = path.join(proc, pid);
    const raw = await fs.promises
      .readFile(path.join(dir, 'cmdline'))
      .catch(() => null);
    if (!raw?.length) continue;
    const args = raw.toString('utf8').split('\0');
    if (args[args.length - 1] === '') args.pop();
    const core = coreCommandLine(args);
    if (!core) continue;
    const owner = (await fs.promises.stat(dir).catch(() => null))?.uid;
    if (uid !== undefined && owner !== uid) continue;
    const cwd = await fs.promises
      .readlink(path.join(dir, 'cwd'))
      .catch(() => null);
    found.push({ cwd, ...core });
  }
  return found;
};

const runCommand = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { maxBuffer: 4 * 1024 * 1024, timeout: 5_000 },
      (_error, stdout) => resolve(String(stdout ?? ''))
    );
  });

/**
 * The Cores this user runs on macOS, from `ps`, with each one's working
 * folder from `lsof`. `ps` shows a command line as one string, split here at
 * spaces, so a jar in a folder with a space in its name isn't recognised.
 */
export const findRunningCoresMac = async (
  run: (file: string, args: string[]) => Promise<string> = runCommand,
  uid = process.getuid?.()
): Promise<RunningCore[]> => {
  const found: RunningCore[] = [];
  const lines = (await run('ps', ['-axo', 'pid=,uid=,args='])).split('\n');
  for (const line of lines) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match || (uid !== undefined && Number(match[2]) !== uid)) continue;
    const core = coreCommandLine(match[3].split(/\s+/));
    if (!core) continue;
    const lsof = await run('lsof', ['-a', '-p', match[1], '-d', 'cwd', '-Fn']);
    const cwd =
      lsof
        .split('\n')
        .find((field) => field.startsWith('n'))
        ?.slice(1) || null;
    found.push({ cwd, ...core });
  }
  return found;
};

/** The Cores this user runs on this PC, where the system shows them. */
export const findRunningCores = async (): Promise<RunningCore[]> => {
  if (process.platform === 'linux') return findRunningCoresLinux();
  if (process.platform === 'darwin') return findRunningCoresMac();
  // On Windows Core's installer runs Core from its own folder (qortal.exe),
  // which Hub's Core setup knows.
  return [];
};

/**
 * The folder a running Core works in, from what its process shows: its
 * working folder, else the jar's folder (Core's start.sh runs it from
 * there). Null when it shows neither.
 */
export const runningCoreFolder = (core: RunningCore): CoreFolder | null => {
  if (core.cwd)
    return { dir: core.cwd, running: true, settingsFile: core.settingsArg };
  if (path.isAbsolute(core.jar))
    return {
      dir: path.dirname(core.jar),
      running: true,
      settingsFile: core.settingsArg,
    };
  return null;
};

/**
 * The folders the Core Hub talks to may run from, the likeliest first: those
 * of the Cores this user runs, then those Hub's Core setup knows. A folder
 * whose settings give Core's API another port, such as a testnet Core's, is
 * another Core's and left out.
 */
export const coreFolders = async (
  deps: Pick<CoreKeyDeps, 'coreUrl' | 'knownFolders' | 'runningCores'>
): Promise<CoreFolder[]> => {
  const running = await (deps.runningCores ?? findRunningCores)().catch(
    () => [] as RunningCore[]
  );
  const known = await deps.knownFolders().catch(() => [] as string[]);
  const port = portOf(deps.coreUrl);
  const folders: CoreFolder[] = [];
  const settingsOf = (folder: CoreFolder) =>
    path.resolve(folder.dir, folder.settingsFile || SETTINGS_FILE);
  for (const folder of [
    ...running.map(runningCoreFolder),
    ...known.map((dir): CoreFolder => ({ dir })),
  ]) {
    if (!folder?.dir) continue;
    const next: CoreFolder = {
      dir: path.resolve(folder.dir),
      settingsFile: folder.settingsFile ?? null,
      ...(folder.running ? { running: true } : {}),
    };
    const same = folders.some(
      (other) =>
        other.dir === next.dir && settingsOf(other) === settingsOf(next)
    );
    if (same) continue;
    // Settings Hub can't read leave the port open: the folder stays.
    const read = port ? await readCoreSettings(next) : null;
    const apiPort = read?.state === 'read' ? coreApiPort(read.settings) : null;
    if (apiPort === null || apiPort === port) folders.push(next);
  }
  return folders;
};

/**
 * Whether a Core is known to work in this folder: one this user runs does,
 * or it holds Core's jar. A folder Hub's setup only names by default may
 * hold no Core at all.
 */
const isCoreFolder = async (folder: CoreFolder): Promise<boolean> => {
  if (folder.running) return true;
  try {
    return (await fs.promises.stat(path.join(folder.dir, CORE_JAR))).isFile();
  } catch {
    return false;
  }
};

/**
 * Where Core's key file may be, for one folder a Core may run from: the
 * folder the key would be in, and whether a Core is known to keep its key
 * there (`isCoreFolder`); or the settings file Hub couldn't read: a Core
 * running with it keeps its key where Hub can't tell, so no folder is
 * guessed.
 */
export type KeyFolder =
  | { state: 'folder'; folder: string; holdsCore: boolean }
  | Extract<CoreSettingsRead, { state: 'unreadable' }>;

/** Where Core's key file may be: one record per folder, the likeliest first. */
export const keyFolders = async (
  folders: CoreFolder[]
): Promise<KeyFolder[]> => {
  const found: KeyFolder[] = [];
  for (const folder of folders) {
    const keyFolder = await keyFolderOf(folder);
    found.push(
      keyFolder.state === 'unreadable'
        ? keyFolder
        : { ...keyFolder, holdsCore: await isCoreFolder(folder) }
    );
  }
  return found;
};

/** The folders the key may be in, each once, the likeliest first. */
const foldersIn = (found: KeyFolder[]): string[] => [
  ...new Set(
    found.flatMap((one) => (one.state === 'folder' ? [one.folder] : []))
  ),
];

type KeyFile =
  | { state: 'key'; key: string }
  | { state: 'empty' | 'missing' | 'unusable' }
  | { state: 'unreadable'; code: string };

/** Whether a key goes in a request header as it is, as fetch sends it. */
const fitsInHeader = (key: string): boolean => {
  try {
    return new Headers({ 'X-API-KEY': key }).get('X-API-KEY') === key;
  } catch {
    return false;
  }
};

const readKeyFile = async (file: string): Promise<KeyFile> => {
  try {
    const key = (await fs.promises.readFile(file, 'utf8')).trim();
    if (!key) return { state: 'empty' };
    // A line break or a character a header can't carry: no request can
    // give Core this key, so Hub can't use it.
    return fitsInHeader(key) ? { key, state: 'key' } : { state: 'unusable' };
  } catch (error) {
    if (isMissing(error)) return { state: 'missing' };
    return { code: errorCode(error), state: 'unreadable' };
  }
};

const removeKeyFile = async (file: string): Promise<void> => {
  try {
    await fs.promises.unlink(file);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
};

/** Whether Core takes this key, asked with the key in its header only. */
export const askCoreAboutKey = async (
  deps: Pick<CoreKeyDeps, 'coreUrl' | 'fetch'>,
  key: string
): Promise<CoreKeyAnswer> => {
  try {
    const response = await (deps.fetch ?? fetch)(
      `${deps.coreUrl}/admin/apikey/test`,
      {
        headers: { 'X-API-KEY': key },
        // The key goes to Core alone, never on to where a redirect points.
        // A redirect, from a proxy in front of Core say, is no-answer then,
        // and findCoreApiKey uses a key Core gave no answer about.
        redirect: 'error',
        signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      }
    );
    if (response.status === 401 || response.status === 403) return 'no';
    if (!response.ok) return 'no-answer';
    const text = (await response.text()).trim();
    if (text === 'true') return 'yes';
    return text === 'false' ? 'no' : 'no-answer';
  } catch {
    return 'no-answer';
  }
};

/**
 * The key's folder as Core gives it in `GET /admin/settings`, asked without
 * a key: Cores so far answer, a Core that wants the key there doesn't. Null
 * when Core doesn't say, or names a folder relative to its own.
 */
export const keyFolderFromCore = async (
  deps: Pick<CoreKeyDeps, 'coreUrl' | 'fetch'>
): Promise<string | null> => {
  try {
    const response = await (deps.fetch ?? fetch)(
      `${deps.coreUrl}/admin/settings`,
      { signal: AbortSignal.timeout(ASK_TIMEOUT_MS) }
    );
    if (!response.ok) return null;
    const folder = ((await response.json()) as { apiKeyPath?: unknown })
      ?.apiKeyPath;
    if (typeof folder !== 'string' || !path.isAbsolute(folder.trim()))
      return null;
    return path.resolve(folder.trim());
  } catch {
    return null;
  }
};

/** Core gave no answer at all: it's stopped, starting or busy. */
class NoAnswerFromCore extends Error {}

/**
 * A new key from Core, asked without a key. Core makes one then only while
 * it has no key file, or, while its localAuthBypassEnabled is on, for any
 * request from this PC: then it replaces the key it has.
 */
const newKeyFromCore = async (
  deps: Pick<CoreKeyDeps, 'coreUrl' | 'fetch'>
): Promise<string> => {
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(
      `${deps.coreUrl}/admin/apikey/generate`,
      { method: 'POST', signal: AbortSignal.timeout(ASK_TIMEOUT_MS) }
    );
  } catch (error) {
    throw new NoAnswerFromCore(
      `Core didn't answer: ${(error as Error)?.message}`
    );
  }
  if (!response.ok)
    throw new Error(`Core made no new key (HTTP ${response.status})`);
  const key = (await response.text()).trim();
  if (!key) throw new Error('Core sent an empty key');
  return key;
};

/**
 * The API key of the Core on this PC: the first key file whose key Core
 * takes, from the folders Core may keep it in. When there's none, Core is
 * asked for a new key, unless a key file or a settings file Hub can't read
 * may hide Core's key (a new key would replace it). Throws, saying where Hub
 * looked, when there's no key.
 */
export const findCoreApiKey = async (deps: CoreKeyDeps): Promise<string> => {
  const looked: string[] = [];
  const emptyFiles: string[] = [];
  const unreadableFiles: string[] = [];
  const keyIn = async (folder: string): Promise<string | null> => {
    const file = path.join(folder, KEY_FILE);
    const read = await readKeyFile(file);
    if (read.state === 'key') {
      // A key Core can't be asked about yet (busy, starting) is the best
      // there is: asking again elsewhere would only wait as long again.
      if ((await askCoreAboutKey(deps, read.key)) !== 'no') return read.key;
      looked.push(`${file} (refused by Core)`);
      return null;
    }
    if (read.state === 'empty') emptyFiles.push(file);
    if (read.state === 'unreadable') unreadableFiles.push(file);
    looked.push(
      `${file} (${read.state === 'unreadable' ? read.code : read.state})`
    );
    return null;
  };

  const found = await keyFolders(await coreFolders(deps));
  const folders = foldersIn(found);
  const unreadableSettings = [
    ...new Set(
      found.flatMap((one) =>
        one.state === 'unreadable' ? [`${one.file} (${one.code})`] : []
      )
    ),
  ];
  const coreKnown = found.some(
    (one) => one.state === 'folder' && one.holdsCore
  );
  for (const folder of folders) {
    const key = await keyIn(folder);
    if (key) return key;
  }
  const fromCore = await keyFolderFromCore(deps);
  if (fromCore && !folders.includes(fromCore)) {
    const key = await keyIn(fromCore);
    if (key) return key;
  }

  const noKey = `No API key for the Core on this PC. Looked in: ${
    looked.join(', ') || 'no folder'
  }.`;
  // Core may hold the key in that file, and a new key could replace it.
  if (unreadableFiles.length)
    throw new Error(
      `${noKey} No new key asked for: Hub can't read a key file.`
    );
  // A Core may run with those settings and keep its key where they say: a
  // new key could replace one that Core holds. Not when Core named its key
  // folder itself.
  if (unreadableSettings.length && !fromCore)
    throw new Error(
      `${noKey} No new key asked for: Hub can't read Core's settings in ${unreadableSettings.join(
        ', '
      )}.`
    );
  // No folder Hub looked in is known to be a Core's: Core runs where Hub
  // can't see, and with localAuthBypassEnabled on a new key would replace
  // the key it holds. Not when Core named its key folder itself. On Linux
  // and macOS a Core this user runs counts once Hub knows its process (a
  // `java … -jar …qortal.jar` command line) and sees its folder: a Core run
  // by another user or from a jar with another name, one in a macOS folder
  // whose name has a space, or one whose process doesn't show its folder
  // gets here. On Windows Hub doesn't look at processes: it gets here
  // whenever no folder it knows holds qortal.jar.
  if (!coreKnown && !fromCore)
    throw new Error(
      `${noKey} No new key asked for: Hub found no folder a Core runs from.`
    );
  // An empty key file holds no key, but Core makes no new one while it's
  // there.
  for (const file of emptyFiles) await removeKeyFile(file).catch(() => {});
  try {
    return await newKeyFromCore(deps);
  } catch (error) {
    throw new Error(`${noKey} ${(error as Error).message}.`);
  }
};

/**
 * Has Core make a new key. Core makes one without a key only while it has no
 * key file, so when it has one, the key file whose key Core refuses goes
 * first: in the folder Core names where it still says (Cores so far), else
 * the first key file in the folders Core may keep it in. A key file whose
 * key Core takes stays, and that key is the answer; nothing goes while Core
 * doesn't answer. Resolves to the key; throws when there's none.
 */
export const resetCoreApiKey = async (deps: CoreKeyDeps): Promise<string> => {
  // Without a key file Core makes a key at once, and no file needs to go.
  let failed: unknown;
  try {
    return await newKeyFromCore(deps);
  } catch (error) {
    if (error instanceof NoAnswerFromCore) throw error;
    failed = error;
  }
  const fromCore = await keyFolderFromCore(deps);
  const folders = fromCore
    ? [fromCore]
    : foldersIn(await keyFolders(await coreFolders(deps)));
  for (const folder of folders) {
    const file = path.join(folder, KEY_FILE);
    const read = await readKeyFile(file);
    if (read.state === 'missing') continue;
    if (read.state === 'key') {
      const answer = await askCoreAboutKey(deps, read.key);
      if (answer === 'yes') return read.key;
      if (answer === 'no-answer')
        throw new Error(`Core didn't answer about the key in ${file}`);
    }
    // A key Core refuses, an empty file, or one Hub can't read or send.
    await removeKeyFile(file);
    return newKeyFromCore(deps);
  }
  throw failed;
};

#!/usr/bin/env node
/**
 * Before `electron:start`: make Reticulum available without apt-installing pip/venv.
 *
 * 1. Frozen `resources/reticulum/rnsd` — no Python (use `npm run bundle:reticulum` in CI).
 * 2. Existing dev venv or system Python with the packages of `reticulum/packages.txt`,
 *    and Reticulum with Hub's changes in `.build/reticulum`.
 * 3. Otherwise: download PyPA `get-pip.py`, bootstrap pip into user site, install these
 *    packages, and have `reticulum/prepare.py` put Reticulum there. What else the
 *    computer has of Reticulum stays as it is.
 *
 * Requires: Python **3.9+** on PATH (standard on Ubuntu desktop) and network once for get-pip + PyPI.
 * Skip: QORTAL_RETICULUM_SKIP_ENSURE=1
 *
 * Progress lines for UI: __RET_ENSURE__:<key> on stdout.
 * Quiet pip output when: RETICULUM_ENSURE_QUIET=1 (Electron loader).
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(__dirname, '..');
const resources = path.join(electronRoot, 'resources');

const GET_PIP_URL = 'https://bootstrap.pypa.io/get-pip.py';
const prepareScript = path.join(electronRoot, 'reticulum', 'prepare.py');
const packages = path.join(electronRoot, 'reticulum', 'packages.txt');
const prepared = path.join(electronRoot, '.build', 'reticulum');
const quiet = process.env.RETICULUM_ENSURE_QUIET === '1';

const systemNames =
  process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];

function progress(step) {
  console.log(`__RET_ENSURE__:${step}`);
}

function spawnPy(name, args, opts = {}) {
  const { stdio: stdioOpt, env: envExtra, ...rest } = opts;
  // A shell gets one line: what has a space in it needs its marks.
  const shell = process.platform === 'win32';
  const words = shell
    ? args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))
    : args;
  return spawnSync(name, words, {
    encoding: 'utf8',
    windowsHide: true,
    shell,
    ...rest,
    env: envExtra ? { ...process.env, ...envExtra } : { ...process.env },
    stdio: stdioOpt ?? (quiet ? 'ignore' : 'inherit'),
  });
}

const pipEnv = {
  PIP_DISABLE_PIP_VERSION_CHECK: '1',
  PIP_BREAK_SYSTEM_PACKAGES: '1',
};

/** Everything is in place for this Python. */
function isReady(name) {
  return (
    spawnPy(name, [prepareScript, '--check', prepared], { stdio: 'ignore' })
      .status === 0
  );
}

function isPython39Plus(name) {
  const r = spawnPy(name, [
    '-c',
    'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)',
  ]);
  return r.status === 0;
}

function hasPipModule(name) {
  return spawnPy(name, ['-m', 'pip', '--version']).status === 0;
}

async function downloadGetPip(destPath) {
  const res = await fetch(GET_PIP_URL, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`GET ${GET_PIP_URL} failed: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.promises.writeFile(destPath, buf);
}

/** Bootstrap pip with official get-pip.py (no OS python3-pip package required). */
async function ensureUserPip(name) {
  if (hasPipModule(name)) return true;

  if (!isPython39Plus(name)) return false;

  console.log(
    `[ensure-reticulum] No pip for ${name}; bootstrapping with get-pip.py (PyPA)…`
  );
  progress('get_pip_download');

  const tmp = path.join(os.tmpdir(), `qortal-get-pip-${Date.now()}.py`);
  try {
    await downloadGetPip(tmp);
  } catch (e) {
    console.error(
      '[ensure-reticulum] Could not download get-pip.py:',
      e.message
    );
    return false;
  }

  progress('get_pip_run');
  const stdioOpt = quiet ? 'ignore' : 'inherit';
  // Debian/Ubuntu PEP 668 blocks get-pip.py --user unless --break-system-packages is passed.
  let boot;
  if (process.platform === 'win32') {
    boot = spawnPy(name, [tmp, '--user'], { stdio: stdioOpt, env: pipEnv });
  } else {
    boot = spawnPy(name, [tmp, '--user', '--break-system-packages'], {
      stdio: stdioOpt,
      env: pipEnv,
    });
    if (boot.status !== 0) {
      boot = spawnPy(name, [tmp, '--user'], { stdio: stdioOpt, env: pipEnv });
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {
    // ignore
  }

  if (boot.status !== 0) {
    console.error(
      `[ensure-reticulum] get-pip.py failed for ${name} (exit ${boot.status}).`
    );
    return false;
  }

  return hasPipModule(name);
}

function installWith(name, { user }) {
  const install = ['-m', 'pip', 'install'];
  if (user) install.push('--user');
  const attempts = [
    [...install, '--break-system-packages', '-r', packages],
    [...install, '-r', packages],
  ];
  if (process.platform === 'win32') attempts.reverse();
  for (const args of attempts) {
    if (spawnPy(name, args, { env: pipEnv }).status !== 0) continue;
    if (spawnPy(name, [prepareScript, prepared]).status !== 0) continue;
    if (isReady(name)) return true;
  }
  return false;
}

async function main() {
  if (process.env.QORTAL_RETICULUM_SKIP_ENSURE === '1') {
    return;
  }

  const venvPythonCandidates =
    process.platform === 'win32'
      ? [
          path.join(
            resources,
            'reticulum-runtime',
            'venv',
            'Scripts',
            'python.exe'
          ),
        ]
      : [
          path.join(resources, 'reticulum-runtime', 'venv', 'bin', 'python3'),
          path.join(resources, 'reticulum-runtime', 'venv', 'bin', 'python'),
        ];

  for (const p of venvPythonCandidates) {
    if (!fs.existsSync(p)) continue;
    if (isReady(p)) return;
    console.log('[ensure-reticulum] Updating the dev venv');
    if (installWith(p, { user: false })) return;
  }

  if (systemNames.some(isReady)) return;

  progress('need_install');
  progress('get_pip_check');
  console.log(
    '[ensure-reticulum] Ensuring pip, the packages Reticulum needs (user install, no sudo) and Reticulum'
  );

  for (const name of systemNames) {
    if (!isPython39Plus(name)) continue;
    await ensureUserPip(name);
  }

  progress('pip_install_rns');
  if (
    systemNames.some(
      (name) => isPython39Plus(name) && installWith(name, { user: true })
    )
  ) {
    console.log(`[ensure-reticulum] Reticulum is ready in ${prepared}`);
    progress('done');
    return;
  }

  console.error(`
[ensure-reticulum] Could not set up Reticulum automatically.

  • Need Python 3.9+ on PATH and internet (downloads get-pip.py + PyPI once).

  • Release builds: run on CI/macOS/Windows/Linux per arch:
      npm run bundle:reticulum
    and commit or ship the frozen binary under resources/reticulum/
    so end users need no Python at all.

  • Skip this step when developing: QORTAL_RETICULUM_SKIP_ENSURE=1
`);
  process.exit(1);
}

main().catch((e) => {
  console.error('[ensure-reticulum]', e);
  process.exit(1);
});

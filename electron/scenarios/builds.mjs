/**
 * Where scenarios find compiled Hub code.
 *
 * By default that is this checkout's `electron/build`. `QCHAT_LEGACY_BUILD` can
 * name a second, older build (for example Hub 3.0.3's), so a scenario can run
 * an old manager beside a new one. See readme.md, "Older Hubs".
 *
 * Paths come from `fileURLToPath`, never from `URL.pathname`: the pathname is
 * percent-encoded, so a checkout under a folder with a space in its name
 * resolved to a folder that doesn't exist.
 */

import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LEGACY_BUILD_ENV = 'QCHAT_LEGACY_BUILD';

/** The `electron/` folder above a module in `electron/scenarios/`. */
export function electronDirFor(moduleUrl) {
  return dirname(dirname(fileURLToPath(moduleUrl)));
}

export const ELECTRON_DIR = electronDirFor(import.meta.url);
export const DEFAULT_BUILD_DIR = join(ELECTRON_DIR, 'build');

const loadedBuilds = new Map();

/**
 * Load the chat modules of one build folder, laid out like `electron/build`
 * (`src/reticulum-chat.js`, `src/reticulum-chat-db.js`, and `src/presence.js`,
 * whose canonical form identities sign with). Each folder is loaded once, so
 * every manager made from it shares one module. `dir` is the real path: Node
 * loads a module once per real path, so two names for one folder are one
 * build.
 */
export function loadBuild(buildDir = DEFAULT_BUILD_DIR) {
  const chatPath = join(resolve(buildDir), 'src', 'reticulum-chat.js');
  if (!existsSync(chatPath)) {
    throw new Error(
      `no compiled Hub in ${resolve(buildDir)}: ${chatPath} is missing. ` +
        'Compile it first (see electron/scenarios/readme.md).'
    );
  }
  const dir = realpathSync(resolve(buildDir));
  const loaded = loadedBuilds.get(dir);
  if (loaded) return loaded;

  // Relative requires resolve against this file's folder; it needn't exist.
  const req = createRequire(join(dir, 'scenario-loader.js'));
  const chat = req('./src/reticulum-chat.js');
  const db = req('./src/reticulum-chat-db.js');
  const presence = req('./src/presence.js');
  // The envelope module exists only in builds that open envelopes.
  const e2e = existsSync(join(dir, 'src', 'reticulum-e2e.js'))
    ? req('./src/reticulum-e2e.js')
    : null;
  const build = Object.freeze({
    dir,
    chat,
    db,
    presence,
    e2e,
    ReticulumChatManager: chat.ReticulumChatManager,
  });
  loadedBuilds.set(dir, build);
  return build;
}

/**
 * The build a manager runs: a build folder, a build `loadBuild` returned, or
 * this checkout's build when none is given.
 */
export function resolveBuild(build) {
  if (build === undefined || build === null) return loadBuild();
  if (typeof build === 'string') return loadBuild(build);
  if (typeof build?.ReticulumChatManager !== 'function') {
    throw new Error('build must be a build folder or what loadBuild returned');
  }
  return build;
}

/** The folder `QCHAT_LEGACY_BUILD` names, or `null` when it is unset. */
export function legacyBuildDir(env = process.env) {
  const value = String(env[LEGACY_BUILD_ENV] ?? '').trim();
  return value ? resolve(value) : null;
}

/**
 * For a scenario that needs an older Hub: `{ build }` when
 * `QCHAT_LEGACY_BUILD` names a folder, `{ skip }` with the reason when it is
 * unset. A named folder without a compiled Hub throws: a wrong path must fail
 * the scenario, not skip it.
 */
export function legacyBuildForScenario(env = process.env) {
  const dir = legacyBuildDir(env);
  if (!dir) {
    return {
      skip:
        `needs an older Hub's build: set ${LEGACY_BUILD_ENV} ` +
        '(see electron/scenarios/readme.md)',
    };
  }
  return { build: loadBuild(dir) };
}

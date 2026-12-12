import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LEGACY_BUILD_ENV,
  electronDirFor,
  legacyBuildDir,
  legacyBuildForScenario,
  loadBuild,
  resolveBuild,
} from './builds.mjs';
import { makeIdentity, nacl, signEvent } from './identity.mjs';

const madeDirs: string[] = [];

afterEach(() => {
  for (const dir of madeDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A temp folder whose path has a space in it. */
function makeSpacedDir() {
  const dir = mkdtempSync(join(tmpdir(), 'scenario builds '));
  madeDirs.push(dir);
  return dir;
}

/** A folder laid out like `electron/build`, with a stand-in manager class. */
function writeFakeBuild(dir: string, marker: string) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{ "type": "commonjs" }\n');
  writeFileSync(
    join(dir, 'src', 'reticulum-chat.js'),
    [
      'class ReticulumChatManager {',
      '  constructor(options) { this.options = options; }',
      '}',
      'exports.ReticulumChatManager = ReticulumChatManager;',
      `exports.marker = ${JSON.stringify(marker)};`,
      "exports.hashReticulumChatPayload = (payload) => 'hash:' + payload;",
      'exports.buildReticulumChatSignedFields = (event) => ({',
      '  eventId: event.eventId,',
      '  payloadHash: event.payloadHash,',
      '});',
      '',
    ].join('\n')
  );
  writeFileSync(
    join(dir, 'src', 'reticulum-chat-db.js'),
    "exports.RETICULUM_CHAT_DEFAULT_CHANNEL_ID = 'general';\n"
  );
  // A canonical form of its own, so a signature shows which build made it.
  writeFileSync(
    join(dir, 'src', 'presence.js'),
    [
      "exports.base58Encode = (bytes) => Buffer.from(bytes).toString('hex');",
      'exports.deriveAddressFromPublicKey = (publicKey) =>',
      `  ${JSON.stringify(marker)} + '-' + publicKey.slice(0, 8);`,
      'exports.canonicalizeForSigning = (fields) =>',
      `  Buffer.from(${JSON.stringify(marker)} + ':' + JSON.stringify(fields));`,
      '',
    ].join('\n')
  );
  return dir;
}

/** Whether `signature` (hex, as the fake build encodes) signs `message`. */
function signs(
  signature: string,
  message: string,
  publicKey: Uint8Array
): boolean {
  return nacl.sign.detached.verify(
    new Uint8Array(Buffer.from(message)),
    new Uint8Array(Buffer.from(signature, 'hex')),
    publicKey
  );
}

describe('electronDirFor', () => {
  it('gives the electron folder of a checkout whose path has spaces', () => {
    const checkout = join(tmpdir(), 'Hub checkouts', 'with space');
    const moduleUrl = pathToFileURL(
      join(checkout, 'electron', 'scenarios', 'manager.mjs')
    ).href;
    expect(moduleUrl).toContain('%20');

    expect(electronDirFor(moduleUrl)).toBe(join(checkout, 'electron'));
  });
});

describe('loadBuild', () => {
  it('loads a build folder whose path has spaces, once', () => {
    const dir = writeFakeBuild(join(makeSpacedDir(), 'old build'), 'old');

    const build = loadBuild(dir);

    expect(build.dir).toBe(realpathSync(dir));
    expect(build.chat.marker).toBe('old');
    expect(build.ReticulumChatManager).toBe(build.chat.ReticulumChatManager);
    expect(build.db.RETICULUM_CHAT_DEFAULT_CHANNEL_ID).toBe('general');
    expect(loadBuild(dir)).toBe(build);
  });

  it('treats a link to a build folder as that build', () => {
    const base = makeSpacedDir();
    const dir = writeFakeBuild(join(base, 'real build'), 'linked');
    const link = join(base, 'link to build');
    // A junction on Windows, which needs no symlink rights; ignored elsewhere.
    symlinkSync(dir, link, 'junction');

    expect(loadBuild(link)).toBe(loadBuild(dir));
    expect(loadBuild(link).dir).toBe(realpathSync(dir));
  });

  it('names the folder when it holds no compiled Hub', () => {
    const dir = makeSpacedDir();

    expect(() => loadBuild(dir)).toThrow(`no compiled Hub in ${dir}`);
  });
});

describe('resolveBuild', () => {
  it('loads a folder, and passes a loaded build through', () => {
    const dir = writeFakeBuild(join(makeSpacedDir(), 'build'), 'folder');
    const build = loadBuild(dir);

    expect(resolveBuild(dir)).toBe(build);
    expect(resolveBuild(build)).toBe(build);
  });

  it('refuses anything else', () => {
    expect(() => resolveBuild({ dir: '/nowhere' })).toThrow(
      'build must be a build folder or what loadBuild returned'
    );
  });
});

describe('legacyBuildDir', () => {
  it('is null when the variable is unset or blank', () => {
    expect(legacyBuildDir({})).toBeNull();
    expect(legacyBuildDir({ [LEGACY_BUILD_ENV]: '  ' })).toBeNull();
  });

  it('resolves a relative folder against the working folder', () => {
    expect(legacyBuildDir({ [LEGACY_BUILD_ENV]: 'old hub/build' })).toBe(
      resolve('old hub/build')
    );
  });
});

describe('legacyBuildForScenario', () => {
  it('skips, naming the variable, when it is unset', () => {
    const result = legacyBuildForScenario({});

    expect(result.build).toBeUndefined();
    expect(result.skip).toContain(LEGACY_BUILD_ENV);
  });

  it('gives the build the variable names', () => {
    const dir = writeFakeBuild(join(makeSpacedDir(), '3.0.3'), 'legacy');

    const result = legacyBuildForScenario({ [LEGACY_BUILD_ENV]: dir });

    expect(result.skip).toBeUndefined();
    expect(result.build.chat.marker).toBe('legacy');
  });

  it('fails, not skips, when the named folder holds no compiled Hub', () => {
    const dir = makeSpacedDir();

    expect(() => legacyBuildForScenario({ [LEGACY_BUILD_ENV]: dir })).toThrow(
      'no compiled Hub'
    );
  });
});

describe('makeIdentity', () => {
  it('derives its address and signs in the build it is given', async () => {
    const dir = writeFakeBuild(join(makeSpacedDir(), 'old build'), 'old');

    const identity = makeIdentity({ label: 'bob', build: dir });
    const signed = await identity.signLocalFields({ text: 'hello' });

    expect(identity.scenarioBuild).toBe(loadBuild(dir));
    expect(identity.address).toBe(`old-${identity.publicKey.slice(0, 8)}`);
    expect(
      signs(
        signed.signature,
        `old:${JSON.stringify({
          authorAddress: identity.address,
          authorPublicKey: identity.publicKey,
          text: 'hello',
        })}`,
        identity.keyPair.publicKey
      )
    ).toBe(true);
  });

  it("signs an event in its own build's canonical form", () => {
    const build = loadBuild(
      writeFakeBuild(join(makeSpacedDir(), 'old build'), 'old')
    );
    const identity = makeIdentity({ label: 'bob', build });

    const event = signEvent(identity, build.chat, { eventId: 'evt-1' });

    expect(event.payloadHash).toBe('hash:payload-evt-1');
    expect(
      signs(
        event.signature,
        `old:${JSON.stringify({
          eventId: 'evt-1',
          payloadHash: 'hash:payload-evt-1',
        })}`,
        identity.keyPair.publicKey
      )
    ).toBe(true);
  });
});

import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { createPackage } = require('@electron/asar');
const { verifyWalletPackage } = require('../scripts/verify-wallet-package.cjs');
const afterPack = require('../scripts/afterPack.js');

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'qortal-wallet-package-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function archive(files: Record<string, string>) {
  const source = path.join(root, 'source');
  mkdirSync(source, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(source, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const resources = path.join(root, 'Qortal Hub.app', 'Contents', 'Resources');
  mkdirSync(resources, { recursive: true });
  const output = path.join(resources, 'app.asar');
  await createPackage(source, output);
  return { resources, output };
}

const signer = 'build/src/foreign-wallet-signer.js';
const engine = 'build/foreign-wallet-engine.cjs';

describe('packaged wallet components', () => {
  it('rejects the missing engine that caused the Windows import failure', async () => {
    const { output } = await archive({ [signer]: 'signer' });
    expect(() => verifyWalletPackage(output)).toThrow(
      'Packaged wallet component is missing: build/foreign-wallet-engine.cjs'
    );
  });

  it('rejects a missing signer and an empty engine', async () => {
    const { output } = await archive({ [engine]: '' });
    expect(() => verifyWalletPackage(output)).toThrow(
      'Packaged wallet component is empty: build/foreign-wallet-engine.cjs'
    );
    const second = path.join(root, 'second');
    mkdirSync(path.join(second, 'build'), { recursive: true });
    writeFileSync(path.join(second, engine), 'engine');
    const secondAsar = path.join(root, 'second.asar');
    await createPackage(second, secondAsar);
    expect(() => verifyWalletPackage(secondAsar)).toThrow(
      'Packaged wallet component is missing: build/src/foreign-wallet-signer.js'
    );
  });

  it('accepts a package containing both nonempty components', async () => {
    const { output } = await archive({
      [engine]: 'engine',
      [signer]: 'signer',
    });
    expect(() => verifyWalletPackage(output)).not.toThrow();
  });

  it('runs the check through the packaging hook using the packager resources path', async () => {
    const { resources } = await archive({ [signer]: 'signer' });
    const context = {
      appOutDir: root,
      electronPlatformName: 'darwin',
      packager: { getResourcesDir: () => resources },
    };
    await expect(afterPack(context)).rejects.toThrow(
      'Packaged wallet component is missing: build/foreign-wallet-engine.cjs'
    );
  });

  it('configures the hook for every desktop platform', () => {
    for (const config of ['json', 'win', 'lin', 'arm', 'mac']) {
      const suffix = config === 'json' ? '' : `.${config}`;
      const file = path.resolve(
        `electron/electron-builder.config${suffix}.json`
      );
      expect(JSON.parse(readFileSync(file, 'utf8')).afterPack).toBe(
        'scripts/afterPack.js'
      );
    }
  });

  it('lets prepackaged workflows verify an archive explicitly', async () => {
    const { output } = await archive({ [signer]: 'signer' });
    const result = spawnSync(
      process.execPath,
      [path.resolve('electron/scripts/verify-wallet-package.cjs'), output],
      { encoding: 'utf8' }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('build/foreign-wallet-engine.cjs');
  });
});

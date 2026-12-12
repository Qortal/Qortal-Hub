#!/usr/bin/env node
/**
 * Run every scenario and summarise.
 *
 * Each scenario runs in its own process, because scenarios install process-wide
 * state (temp databases, worker pools) and one failure must not take the rest
 * with it. Exit code is 1 if any scenario failed, 0 if all passed or were
 * skipped (a scenario that needs `QCHAT_LEGACY_BUILD` when it is unset).
 *
 * Usage:
 *   node electron/scenarios/run-all.mjs
 *   node electron/scenarios/run-all.mjs --filter notification-
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(HERE, 'runner.mjs');

const filterIndex = process.argv.indexOf('--filter');
const filter = filterIndex >= 0 ? process.argv[filterIndex + 1] : null;

function listScenarios() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER, '--list'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`--list exited ${code}`));
        return;
      }
      resolve(out.trim().split('\n').filter(Boolean));
    });
  });
}

/**
 * A scenario may declare `knownFailure: '<reason>'`. It still runs and still
 * reports, but does not fail the suite — a tracked gap rather than a green tick
 * over a red assertion. `--include-known-failures` makes them fatal again.
 */
async function readKnownFailure(name) {
  try {
    const module = await import(
      new URL(`./scenarios/${name}.mjs`, import.meta.url).href
    );
    return module.default?.knownFailure ?? null;
  } catch {
    return null;
  }
}

function runScenario(name) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, name], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.on('error', () =>
      resolve({ name, ok: false, summary: 'spawn failed' })
    );
    child.on('exit', (code) => {
      // The scenario's own last line already starts with PASS/FAIL/SKIP, so
      // store it without the verdict to avoid "PASS  PASS  name: ...".
      const summaryLine = out
        .split('\n')
        .reverse()
        .find((line) => /^\s*(PASS|FAIL|SKIP)\s+\S+:/.test(line));
      const summary = summaryLine
        ? summaryLine.trim().replace(/^(PASS|FAIL|SKIP)\s+/, '')
        : `exit ${code}`;
      const skipped = code === 0 && /^\s*SKIP\s/.test(summaryLine ?? '');
      resolve({ name, ok: code === 0, skipped, summary });
    });
  });
}

const all = await listScenarios();
const selected = filter ? all.filter((name) => name.includes(filter)) : all;

if (selected.length === 0) {
  console.error(
    filter ? `no scenarios match "${filter}"` : 'no scenarios found'
  );
  process.exit(1);
}

console.log(`Running ${selected.length} scenario(s)\n`);

const fatalKnownFailures = process.argv.includes('--include-known-failures');

const results = [];
for (const name of selected) {
  const knownFailure = await readKnownFailure(name);
  const result = await runScenario(name);
  results.push({ ...result, knownFailure });
}

function labelFor(result) {
  if (result.skipped) return 'SKIP';
  if (result.ok) return 'PASS';
  return result.knownFailure ? 'KNOWN' : 'FAIL';
}

console.log('\n--- scenarios ---');
for (const result of results) {
  const label = labelFor(result);
  console.log(`${label.padEnd(5)} ${result.summary || result.name}`);
  if (!result.ok && result.knownFailure) {
    console.log(`      known failure: ${result.knownFailure}`);
  }
}

const failed = results.filter((result) => !result.ok && !result.knownFailure);
const known = results.filter((result) => !result.ok && result.knownFailure);
const skipped = results.filter((result) => result.skipped);
const passed = results.length - failed.length - known.length - skipped.length;

console.log(
  `\n${passed}/${results.length - skipped.length} scenarios passed` +
    (known.length ? `, ${known.length} known failure(s)` : '') +
    (skipped.length ? `, ${skipped.length} skipped` : '')
);

if (fatalKnownFailures && known.length > 0) {
  console.error(
    `\n--include-known-failures: ${known.length} known failure(s) treated as fatal`
  );
  process.exit(1);
}
process.exit(failed.length === 0 ? 0 : 1);

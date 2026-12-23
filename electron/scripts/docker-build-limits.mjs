// Use the engine's resources, not the hardware visible to the outer dev shell.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function buildLimits(info) {
  const bytes = Number(info.MemTotal ?? info.host?.memTotal);
  const cores = Number(info.NCPU ?? info.host?.cpus);
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 1024 ** 2 ||
    !Number.isSafeInteger(cores) ||
    cores < 1
  )
    throw new Error(
      'Container engine did not report usable CPU and memory limits.'
    );
  // Leave at least a quarter for the VM, daemon and filesystem.
  return {
    cpus: Math.min(4, cores),
    memory: Math.min(8192, Math.floor((bytes * 0.75) / 1024 ** 2)) + 'm',
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const input = readFileSync(0, 'utf8').trim();
  if (!input) process.exit(1);
  const { cpus, memory } = buildLimits(JSON.parse(input));
  console.log(cpus, memory);
}

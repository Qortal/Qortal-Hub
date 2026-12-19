// Run with a packaged Electron executable and ELECTRON_RUN_AS_NODE=1:
//   <packaged-executable> smoke-packaged-wallet.cjs <path-to-app.asar>
// The deliberately empty payload contains no keys and must reach validation.
const path = require('node:path');
const { createRequire } = require('node:module');

if (!process.versions.electron || process.argv.length !== 3) {
  console.error('Run with packaged Electron and the path to app.asar.');
  process.exit(2);
}

try {
  const archive = path.resolve(process.argv[2]);
  const load = createRequire(path.join(archive, 'package.json'));
  const wallet = load('./build/src/foreign-wallet-signer.js');
  let rejected = false;
  try {
    wallet.importForeignWalletKeys({});
  } catch (error) {
    if (error.message !== 'Missing wallet key') throw error;
    rejected = true;
  }
  if (!rejected) throw new Error('Empty wallet import was not rejected.');
  wallet.clearForeignWalletSigner();
  console.log(
    `Packaged wallet import reached validation (${process.platform}-${process.arch}, Electron ${process.versions.electron}).`
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

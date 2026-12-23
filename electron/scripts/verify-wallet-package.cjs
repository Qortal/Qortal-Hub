const { extractFile } = require('@electron/asar');

const requiredFiles = [
  'build/foreign-wallet-engine.cjs',
  'build/src/foreign-wallet-signer.js',
];

/** Fail packaging if the signer or its bundled engine is missing or empty. */
function verifyWalletPackage(archive) {
  for (const file of requiredFiles) {
    let contents;
    try {
      contents = extractFile(archive, file);
    } catch (error) {
      throw new Error(`Packaged wallet component is missing: ${file}`, {
        cause: error,
      });
    }
    if (!Buffer.isBuffer(contents) || contents.length === 0) {
      throw new Error(`Packaged wallet component is empty: ${file}`);
    }
  }
}

module.exports = { verifyWalletPackage };

// Also allow verification of an already-packaged app (e.g. --prepackaged).
if (require.main === module) {
  if (process.argv.length !== 3) {
    console.error('Usage: node verify-wallet-package.cjs <path-to-app.asar>');
    process.exitCode = 2;
  } else {
    try {
      verifyWalletPackage(process.argv[2]);
      console.log('Packaged wallet components verified.');
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

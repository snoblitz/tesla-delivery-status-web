import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function generateTeslaKeys(root = process.cwd()) {
  const privatePath = resolve(root, '.keys/tesla-private-key.pem');
  const publicPath = resolve(root, 'public/.well-known/appspecific/com.tesla.3p.public-key.pem');
  if (existsSync(privatePath) || existsSync(publicPath)) {
    throw new Error('A Tesla key already exists. Keep the existing pair; this command never overwrites keys.');
  }
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  mkdirSync(dirname(privatePath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(publicPath), { recursive: true });
  writeFileSync(privatePath, privateKey, { flag: 'wx', mode: 0o600 });
  writeFileSync(publicPath, publicKey, { flag: 'wx', mode: 0o644 });
  return { privatePath, publicPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const paths = generateTeslaKeys();
    console.log(`Public key for deployment: ${paths.publicPath}`);
    console.log(`Private key saved in ${paths.privatePath}. Back it up securely; do not publish it.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

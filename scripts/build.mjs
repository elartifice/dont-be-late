// Builds the extension into dist/ (real Google endpoints, credentials from .env)
// or dist-test/ (--test: every endpoint points at the local mock server).
import { build, context } from 'esbuild';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const test = args.has('--test');
const watch = args.has('--watch');
const outdir = path.join(root, test ? 'dist-test' : 'dist');
const mockPort = Number(process.env.DBL_MOCK_PORT ?? 47813);

function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trim().startsWith('#')) continue;
    out[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

const envPath = path.join(root, '.env');
const env = existsSync(envPath) ? parseEnv(await readFile(envPath, 'utf8')) : {};
const mock = `http://127.0.0.1:${mockPort}`;

const config = test
  ? {
      clientId: 'test-client-id.apps.googleusercontent.com',
      clientSecret: 'test-client-secret',
      authEndpoint: `${mock}/o/oauth2/v2/auth`,
      tokenEndpoint: `${mock}/token`,
      revokeEndpoint: `${mock}/revoke`,
      calendarApiBase: `${mock}/calendar/v3`,
      testMode: true,
    }
  : {
      clientId: env.GOOGLE_OAUTH_CLIENT_ID ?? '',
      clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? '',
      authEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenEndpoint: 'https://oauth2.googleapis.com/token',
      revokeEndpoint: 'https://oauth2.googleapis.com/revoke',
      calendarApiBase: 'https://www.googleapis.com/calendar/v3',
      testMode: false,
    };

async function copyStatic() {
  await cp(path.join(root, 'static'), outdir, { recursive: true });
  // HTML and CSS live next to the TypeScript that drives them.
  for (const dir of ['src/popup', 'src/options']) {
    const full = path.join(root, dir);
    if (!existsSync(full)) continue;
    for (const name of await readdir(full)) {
      if (/\.(html|css|svg|png)$/.test(name)) await cp(path.join(full, name), path.join(outdir, name));
    }
  }
  const manifest = JSON.parse(await readFile(path.join(root, 'static/manifest.json'), 'utf8'));
  if (test) {
    manifest.name = `${manifest.name} (test build)`;
    manifest.host_permissions = [...manifest.host_permissions, 'http://127.0.0.1/*'];
  }
  await writeFile(path.join(outdir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

const options = {
  entryPoints: {
    background: path.join(root, 'src/background/index.ts'),
    popup: path.join(root, 'src/popup/popup.ts'),
    options: path.join(root, 'src/options/options.ts'),
  },
  outdir,
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  // Left readable on purpose: this is a personal, unpacked extension.
  minify: false,
  sourcemap: test || watch ? 'inline' : false,
  define: { __DBL_CONFIG__: JSON.stringify(config) },
  logLevel: 'info',
};

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await copyStatic();

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log(`Watching. Load ${path.relative(root, outdir)}/ as an unpacked extension.`);
} else {
  await build(options);
  if (!test && !config.clientId) {
    console.warn('\nNo GOOGLE_OAUTH_CLIENT_ID in .env: the build works, but adding accounts will be disabled.');
  }
  console.log(`Built ${path.relative(root, outdir)}/${test ? ` (mock server on port ${mockPort})` : ''}`);
}

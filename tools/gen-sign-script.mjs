#!/usr/bin/env node
// Generates the macOS signing script directly from the web UI source
// (hub/index.html) so the script we dispatch to GitHub Actions can never
// drift from the UI. The signer is part of the hub page now.
//
// Usage:
//   node tools/gen-sign-script.mjs --out sign.sh [--b64]
//   node tools/gen-sign-script.mjs --check
//
// Options (override defaults baked into the script):
//   --bundle-id <id>        default app.tomato7991.lime1486
//   --display-name <name>   default KORRIDOR
//   --version <ver>         default 0.0.11
//   --build <num>           default 0
//   --dylib <r2-key>        a dylib to inject (can be given more than once)
//   --inject-method <how>   insert_dylib (default), optool or manual
//   --weak-inject           inject the dylib weakly

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const INDEX = resolve(ROOT, 'hub', 'index.html');

function loadGenerator() {
  // Normalise the line endings: the end marker below is matched literally,
  // and a CRLF file would never match a "\n}\n</script>" search.
  const html = readFileSync(INDEX, 'utf8').replace(/\r\n/g, '\n');
  const start = html.indexOf('function generateSigningScript');
  if (start === -1) throw new Error('generateSigningScript not found in hub/index.html');
  const endMarker = '\n}\n</script>';
  const end = html.indexOf(endMarker, start);
  if (end === -1) throw new Error('could not find end of generateSigningScript in hub/index.html');
  const src = html.slice(start, end + 2);
  // eslint-disable-next-line no-new-func
  return new Function(`return (${src})`)();
}

const BOOLEAN_FLAGS = new Set(['check', 'b64', 'weak-inject']);
// Flags that may be given more than once.
const LIST_FLAGS = new Set(['dylib']);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      args._.push(a);
      continue;
    }
    const key = a.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      args[key] = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`missing value for --${key}`);
    if (LIST_FLAGS.has(key)) {
      if (!Array.isArray(args[key])) args[key] = [];
      args[key].push(value);
      continue;
    }
    args[key] = value;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const generateSigningScript = loadGenerator();

const script = generateSigningScript({
  ipaKey: 'builds/0.0.11-0-915044cf64a0/KORRIDOR.ipa',
  certKey: 'certs/24.p12',
  profileKey: 'profiles/24.mobileprovision',
  bundleId: args['bundle-id'] ?? 'app.tomato7991.lime1486',
  displayName: args['display-name'] ?? 'KORRIDOR',
  version: args.version ?? '0.0.11',
  build: args.build ?? '0',
  dylibs: (args.dylib || []).map((key) => ({ key })),
  injectMethod: args['inject-method'] ?? 'insert_dylib',
  weakInject: Boolean(args['weak-inject']),
  entitlements: {},
  workerUrl: 'https://korridor-ipa-signer-api.xiaolanlin808.workers.dev/api',
});

if (args.check) {
  const problems = [];
  if (/unziq/.test(script)) problems.push("script contains the typo 'unziq' (expected 'unzip')");
  if (!/unzip -q unsigned\.ipa -d \./.test(script)) {
    problems.push("script does not extract the IPA with 'unzip -q unsigned.ipa -d .'");
  }
  // Extracting into a "Payload" subdirectory would produce Payload/Payload/,
  // which iOS refuses to install.
  if (/unzip -q unsigned\.ipa -d Payload/.test(script)) {
    problems.push("script extracts into a Payload subdirectory (would create Payload/Payload/)");
  }
  if (!/PROFILE_BUNDLE_ID/.test(script)) {
    problems.push("script does not derive the bundle id from the provisioning profile");
  }
  if (!/run_with_timeout/.test(script)) {
    problems.push("script does not limit the time of the commands that can wait for an answer");
  }
  // The same script with a dylib, to check the injection.
  const withDylib = generateSigningScript({
    ipaKey: 'builds/0.0.11-0-915044cf64a0/KORRIDOR.ipa',
    certKey: 'certs/24.p12',
    profileKey: 'profiles/24.mobileprovision',
    bundleId: 'com.apps.epid',
    displayName: 'KORRIDOR',
    version: '0.0.11',
    build: '0',
    dylibs: [{ key: 'dylibs/u1-test.dylib' }],
    injectMethod: 'insert_dylib',
    weakInject: false,
    entitlements: {},
    workerUrl: 'https://korridor-ipa-signer-api.xiaolanlin808.workers.dev/api',
  });
  // insert_dylib asks questions it cannot get an answer to on the runner, and
  // without --inplace it writes the patched binary next to the original one.
  for (const flag of ['--inplace', '--all-yes', '--strip-codesig']) {
    if (!withDylib.includes(flag)) {
      problems.push(`the dylib injection does not use ${flag}`);
    }
  }
  if (!/run_with_timeout 300 insert_dylib/.test(withDylib)) {
    problems.push('the dylib injection has no time limit');
  }
  if (problems.length) {
    console.error('FAIL:\n  - ' + problems.join('\n  - '));
    process.exit(1);
  }
  console.log('OK: signing script uses unzip and contains no unziq typo');
  console.log('OK: the dylib injection is safe on a runner without a person');
  process.exit(0);
}

if (args.out) {
  const outPath = resolve(process.cwd(), args.out);
  writeFileSync(outPath, script.endsWith('\n') ? script : script + '\n');
  console.error(`wrote ${outPath}`);
}

if (args.b64) {
  process.stdout.write(Buffer.from(script, 'utf8').toString('base64'));
} else {
  process.stdout.write(script);
}

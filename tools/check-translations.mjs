// Translation completeness audit for the hub page and the signer.
//
// Checks (for every page):
//  1. every data-i18n / data-i18n-aria / data-i18n-placeholder key exists in
//     both English and Chinese
//  2. every t('...') key used in the script exists in both dictionaries
//  3. every visible text node in the markup is covered by a data-i18n element
//     (or is code/punctuation that does not need a translation)
//  4. every placeholder / aria-label / title attribute is translated
//  5. both dictionaries have exactly the same keys

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const problems = [];

// ---------------------------------------------------------- the dictionaries
function readFile(path) {
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

function extract(source, startMarker, endMarker, name) {
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`${name} not found`);
  const end = source.indexOf(endMarker, start);
  if (end === -1) throw new Error(`the end of ${name} not found`);
  return source.slice(start, end + endMarker.length);
}

const hubHtml = readFile(resolve(ROOT, 'hub', 'index.html'));
const signerHtml = readFile(resolve(ROOT, 'signer', 'index.html'));

// The dictionary of the hub (it owns the page).
const hubDictCode = extract(hubHtml, 'var I18N = {', '\n  };', 'the dictionary of the hub');
// eslint-disable-next-line no-new-func
const HUB_I18N = new Function(`${hubDictCode}; return I18N;`)();

// The strings of the signer. They are merged into the dictionary of the hub
// and are the whole dictionary of the standalone signer.
const signerDictCode = extract(signerHtml, 'var SIGNER_I18N = {', '\n};', 'the dictionary of the signer');
// eslint-disable-next-line no-new-func
const SIGNER_I18N = new Function(`${signerDictCode}; return SIGNER_I18N;`)();

const HUB = {
  en: { ...HUB_I18N.en },
  zh: { ...HUB_I18N.zh },
};
for (const key of Object.keys(SIGNER_I18N.en)) {
  if (!(key in HUB.en)) HUB.en[key] = SIGNER_I18N.en[key];
  if (!(key in HUB.zh)) HUB.zh[key] = SIGNER_I18N.zh[key];
}
const SIGNER = {
  en: { ...SIGNER_I18N.en },
  zh: { ...SIGNER_I18N.zh },
};

// ------------------------------------------------------------------ the audit
// text that does not need a translation: numbers, punctuation, code
const IGNORABLE = /^[\s\d.:;/,()[\]{}#*+\-–—&|<>%]*$/;
function isIgnorable(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  if (IGNORABLE.test(clean)) return true;
  if (/^&[a-z]+;$/i.test(clean)) return true;
  return false;
}

function hasI18nAttr(tag) {
  return /data-i18n(?:-aria|-placeholder)?=/.test(tag);
}

function auditPage(name, html, dictionary) {
  const fail = (message) => problems.push(`${name}: ${message}`);

  // 1. both dictionaries must have the same keys
  const enKeys = Object.keys(dictionary.en).sort();
  const zhKeys = Object.keys(dictionary.zh).sort();
  for (const k of enKeys) if (!(k in dictionary.zh)) fail(`zh is missing the key "${k}"`);
  for (const k of zhKeys) if (!(k in dictionary.en)) fail(`en is missing the key "${k}"`);

  // 2. every key that is used has to exist
  const usedKeys = new Set();
  for (const m of html.matchAll(/data-i18n(?:-aria|-placeholder)?="([^"]+)"/g)) usedKeys.add(m[1]);
  for (const m of html.matchAll(/\bt\('([^']+)'\)/g)) usedKeys.add(m[1]);
  for (const m of html.matchAll(/\bt\("([^"]+)"\)/g)) usedKeys.add(m[1]);
  for (const m of html.matchAll(/'(?:status|signer)\.[A-Za-z0-9_]+'/g)) usedKeys.add(m[0].slice(1, -1));

  for (const key of usedKeys) {
    if (!(key in dictionary.en)) fail(`the key "${key}" is used but not in the dictionary`);
    if (!(key in dictionary.zh)) fail(`the key "${key}" is used but not in the Chinese dictionary`);
  }

  // 3. the visible text of the markup
  const bodyStart = html.indexOf('<body');
  const bodyEnd = html.lastIndexOf('</body>');
  let body = html.slice(bodyStart, bodyEnd);
  body = body.replace(/<!--[\s\S]*?-->/g, '');
  body = body.replace(/<script[\s\S]*?<\/script>/g, '');

  const tagRe = /<\/?([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>])*?)(\/?)>/g;
  const SKIP = new Set(['script', 'style', 'code', 'pre']);
  let cursor = 0;
  let m;
  const stack = [];
  while ((m = tagRe.exec(body))) {
    const text = body.slice(cursor, m.index);
    cursor = m.index + m[0].length;
    const tag = m[1].toLowerCase();
    if (text.trim()) {
      const covered = stack.some((s) => s.hasI18n);
      const inSkip = stack.some((s) => SKIP.has(s.tag));
      const noI18n = stack.some((s) => s.noI18n);
      if (!covered && !inSkip && !noI18n && !isIgnorable(text)) {
        fail(`text not translated: ${JSON.stringify(text.replace(/\s+/g, ' ').trim())}`);
      }
    }
    if (m[0].startsWith('</')) {
      stack.pop();
    } else if (!m[3] && !/^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/.test(tag)) {
      stack.push({
        tag,
        hasI18n: hasI18nAttr(m[2]),
        noI18n: /data-no-i18n/.test(m[2]),
      });
    }
  }

  // 4. placeholders, aria-labels and titles
  for (const m of body.matchAll(/<(input|textarea|select|button|a|div|span|summary|label)\b([^>]*)>/g)) {
    const attrs = m[2];
    for (const attr of ['placeholder', 'aria-label', 'title']) {
      const a = new RegExp(`${attr}="([^"]+)"`).exec(attrs);
      if (!a) continue;
      const value = a[1];
      if (/^&#[0-9]+;$/.test(value)) continue; // an icon
      if (hasI18nAttr(attrs)) continue;
      if (/data-no-i18n/.test(attrs)) continue;
      if (isIgnorable(value)) continue; // an example like "1.0.0"
      fail(`${attr} not translated on <${m[1]}>: ${JSON.stringify(value)}`);
    }
  }

  // 5. the status labels that are built in the code
  for (const s of ['queued', 'in_progress', 'waiting', 'requested', 'pending', 'completed']) {
    if (!(`status.${s}` in dictionary.en)) fail(`the status "${s}" has no English label`);
    if (!(`status.${s}` in dictionary.zh)) fail(`the status "${s}" has no Chinese label`);
  }

  return usedKeys.size;
}

const hubKeys = auditPage('hub', hubHtml, HUB);
const signerKeys = auditPage('signer', signerHtml, SIGNER);

// ------------------------------------------------------------------ report
console.log(`hub:    ${Object.keys(HUB.en).length} keys in the dictionary, ${hubKeys} used on the page`);
console.log(`signer: ${Object.keys(SIGNER.en).length} keys in the dictionary, ${signerKeys} used on the page`);
if (problems.length) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems) console.log('  *', p);
  process.exit(1);
}
console.log('\nOK: every text on the page is translated in English and Chinese');

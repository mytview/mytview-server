// Writes the licences of the Rust libraries the shell is built from into one text file, for the
// app's licences folder (desktop/package.sh).
//
//   node desktop/rust-licenses.mjs <out.txt> [--features probe]
//
// Which libraries: what cargo links into the shell for Apple silicon (`cargo tree -e normal`),
// so nothing that only builds or tests it. What is written: each library with the licence it is
// published under and where its source is, then every licence text those libraries carry. A text
// that many of them share word for word (the Apache licence, mostly) is written once, with the
// libraries it came with.
//
// It stops with an error when a library names no licence at all: that one has to be looked at by
// a person before the app is given to anybody.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET = 'aarch64-apple-darwin';
const here = dirname(fileURLToPath(import.meta.url));
const [out, ...rest] = process.argv.slice(2);
if (!out) {
  console.error('usage: rust-licenses.mjs <out.txt> [--features <list>]');
  process.exit(2);
}
const cargo = (...args) =>
  execFileSync('cargo', [...args, ...rest], { cwd: here, encoding: 'utf8', maxBuffer: 64 << 20 });

// "name v1.2.3", sometimes followed by "(proc-macro)", "(/a/path)" or "(*)".
const linked = new Set(
  cargo('tree', '-e', 'normal', '--target', TARGET, '--prefix', 'none', '--format', '{p}')
    .split('\n')
    .map((line) => line.trim().split(' ').slice(0, 2).join(' '))
    .filter(Boolean)
);
const metadata = JSON.parse(cargo('metadata', '--format-version', '1', '--filter-platform', TARGET));
const libraries = metadata.packages
  .filter((p) => p.source !== null && linked.has(`${p.name} v${p.version}`))
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
if (libraries.length < linked.size - 1) {
  console.error(`rust-licenses: cargo lists ${linked.size - 1} libraries and only ${libraries.length} were found.`);
  process.exit(1);
}

const isLicence = /^(licen[sc]e|copying|unlicense|notice|copyright|patents)/i;
const texts = new Map(); // hash -> { name, body, of: [library] }
const lines = [];
const unnamed = [];
for (const lib of libraries) {
  const label = `${lib.name} ${lib.version}`;
  const dir = dirname(lib.manifest_path);
  const files = new Set(readdirSync(dir).filter((f) => isLicence.test(f) && statSync(join(dir, f)).isFile()));
  if (lib.license_file) files.add(lib.license_file);
  if (!lib.license && files.size === 0) unnamed.push(label);
  for (const file of [...files].sort()) {
    const body = readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n').trim();
    if (!body) continue;
    // Compared without regard to spacing: the same licence is wrapped differently here and there.
    const key = createHash('sha256').update(body.replace(/\s+/g, ' ')).digest('hex');
    if (!texts.has(key)) texts.set(key, { name: file.split('/').pop(), body, of: [] });
    texts.get(key).of.push(label);
  }
  lines.push(
    `${label}\n    licence: ${lib.license ?? 'see its licence file below'}` +
      `\n    source:  ${lib.repository ?? lib.homepage ?? `https://crates.io/crates/${lib.name}`}` +
      (files.size === 0 ? '\n    (the package carries no licence file; the text is at its source)' : '')
  );
}
if (unnamed.length) {
  console.error(`rust-licenses: no licence is named by: ${unnamed.join(', ')}`);
  process.exit(1);
}

const rule = '='.repeat(96);
const wrap = (names) => {
  const rows = [''];
  for (const name of names) {
    if (rows.at(-1).length + name.length > 90) rows.push('');
    rows[rows.length - 1] += (rows.at(-1) ? ', ' : '') + name;
  }
  return rows.map((row) => `  ${row}`).join('\n');
};
const parts = [
  'MytView Desktop: the Rust libraries in the app',
  '',
  'The program that shows the window and the menu bar icon is built from the libraries below.',
  'Each is listed with the licence it is published under and where its source can be had. The',
  'licence texts those libraries carry follow the list; a text that several share is given once.',
  '',
  `${libraries.length} libraries`,
  '',
  ...lines,
];
for (const { name, body, of } of [...texts.values()].sort((a, b) => b.of.length - a.of.length)) {
  parts.push('', rule, `${name}, as carried by:`, wrap(of), rule, '', body);
}
writeFileSync(out, parts.join('\n') + '\n');
console.log(`== licences of ${libraries.length} Rust libraries, ${texts.size} texts`);

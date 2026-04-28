/**
 * Postinstall: patch a Strudel transitive-dep packaging bug.
 *
 * @kabelsalat/web@0.4.1 sets type: "module" but main: "dist/index.js"
 * where index.js is a CJS-style IIFE with no ESM exports, while
 * dist/index.mjs has the real named exports (incl. SalatRepl) that
 * @strudel/core's dist bundle imports. Node ESM resolves via main,
 * not module, so without this patch loading @strudel/core throws
 * "does not provide an export named 'SalatRepl'".
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const pkgPath = resolve('node_modules/@kabelsalat/web/package.json');
if (!existsSync(pkgPath)) {
  console.log('[patch-deps] @kabelsalat/web not installed, skipping');
  process.exit(0);
}

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
if (pkg.main === 'dist/index.mjs') {
  console.log('[patch-deps] @kabelsalat/web already patched');
  process.exit(0);
}

pkg.main = 'dist/index.mjs';
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
console.log('[patch-deps] @kabelsalat/web main → dist/index.mjs');

// One readable file without dependencies. npx used to install 113 packages before the first
// start, which took longer than some clients wait and could leave a broken npm cache behind.
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = file => fileURLToPath(new URL(file, import.meta.url));
rmSync(here('dist'), { recursive: true, force: true });
const { metafile } = await build({
  absWorkingDir: here('.'), entryPoints: ['server.ts'], outfile: 'dist/server.js', metafile: true,
  bundle: true, platform: 'node', format: 'esm', target: 'node22', legalComments: 'none',
  // Bundled CommonJS code still loads Node's own modules with require().
  banner: { js: 'import { createRequire as createNodeRequire } from "node:module";\nconst require = createNodeRequire(import.meta.url);' },
});

// The file contains copies of these packages, so their licences travel with it.
const folders = new Set(Object.keys(metafile.inputs).flatMap(file => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file) ?? []));
const notices = [...folders].sort().map(folder => {
  const { name, version, license } = JSON.parse(readFileSync(here(folder + '/package.json'), 'utf8'));
  const files = readdirSync(here(folder)).filter(file => /^(licen[cs]e|notice)/i.test(file)).sort();
  if (!files.some(file => /^licen/i.test(file))) throw new Error(`${name} has no licence file to include`);
  return `${name}@${version} (${license})\n\n${files.map(file => readFileSync(here(`${folder}/${file}`), 'utf8').trim()).join('\n\n')}\n`;
});
writeFileSync(here('dist/THIRD-PARTY-LICENSES.txt'), notices.join(`\n${'='.repeat(80)}\n\n`));
console.log(`Bundled the MCP server with ${notices.length} packages.`);

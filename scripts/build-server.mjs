// Bundles the gateway to dist/server.js with esbuild, injecting the package
// version as __APP_VERSION__ so /api/meta can report what is actually
// running. Flags mirror the previous inline npm-script invocation; the CLI
// alone cannot interpolate the version from package.json.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

await build({
  entryPoints: ['src/server/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/server.js',
  sourcemap: true,
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
  },
  define: { __APP_VERSION__: JSON.stringify(version) }
});

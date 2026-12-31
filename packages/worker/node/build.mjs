// Bundles the Node server (same app code as the Worker) into one file for the Docker image.
import { build } from 'esbuild';
await build({
  entryPoints: [new URL('./server.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', target: 'node22', format: 'esm', outfile: new URL('../dist-node/server.mjs', import.meta.url).pathname,
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  external: ['node:*', 'cloudflare:*'], logLevel: 'info',
});

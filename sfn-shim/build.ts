/**
 * Bundles the shim, the client and the AWS SDK into one file, so the Lambda
 * image needs no node_modules and SDK versions are pinned by the lockfile
 * rather than by the runtime.
 */
import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  // Minified to keep cold starts quick; set NODE_OPTIONS=--enable-source-maps
  // on the function for readable stack traces.
  minify: true,
  sourcemap: true,
  // Some SDK dependencies are CommonJS and call require(); give ESM a shim.
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: "info",
});

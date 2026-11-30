import { defineConfig } from 'tsup';

export default defineConfig({
  // Put the executable shebang in src/cli.ts so it applies only to the CLI.
  entry: { cli: 'src/cli.ts', index: 'src/index.ts' },
  format: ['esm'],
  target: 'node22',
  dts: true,
  clean: true,
  sourcemap: true,
});

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Use one canonical path for both values when the checkout is reached through a Windows drive alias.
const root = realpathSync.native(new URL('./ui', import.meta.url));

export default defineConfig({
  root,
  plugins: [viteSingleFile()],
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  build: {
    outDir: '../dist/ui',
    emptyOutDir: false,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: { input: join(root, 'control-panel.html') },
  },
});

import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server.ts', 'src/database/cli.ts'],
  format: ['esm'],
  target: 'node20',
  outDir: 'dist',
  clean: true,
  splitting: false,
  noExternal: ['@fdz/shared'], // le paquet partagé est en TypeScript : il est intégré au bundle
});

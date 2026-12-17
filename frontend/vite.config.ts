import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const i18n = (f: string) => fileURLToPath(new URL(`./src/i18n/${f}`, import.meta.url));

export default defineConfig({
  // Environnement JSX traduit : les textes affichés passent par le dictionnaire de la langue choisie (src/i18n)
  plugins: [react({ jsxImportSource: 'fdz-i18n' })],
  resolve: {
    alias: [
      { find: /^fdz-i18n\/jsx-runtime$/, replacement: i18n('jsx-runtime.ts') },
      { find: /^fdz-i18n\/jsx-dev-runtime$/, replacement: i18n('jsx-dev-runtime.ts') },
    ],
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:4000',
      '/socket.io': { target: 'http://localhost:4000', ws: true },
    },
  },
  build: { chunkSizeWarningLimit: 1500 },
});

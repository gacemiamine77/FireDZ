import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Les tests d'intégration utilisent une base DÉDIÉE (suffixe _test obligatoire), réinitialisée à chaque exécution.
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/fire_dz_test',
      DEMO_MODE: 'true',
      SCHEDULER_ENABLED: 'false',
      UPLOAD_DIR: '/tmp/fdz-test-uploads',
      JWT_SECRET: 'test-secret-test-secret-test-secret',
    },
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});

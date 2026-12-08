import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(__dirname, '.'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup-env.ts', 'tests/pg-contract-database.ts'],
    // jsdom 对 about:blank(不透明 origin)不给 localStorage/ sessionStorage——
    // 碰存储的测试(freshness-sync 等)需要真 origin。
    environmentOptions: {
      jsdom: { url: 'http://localhost' },
    },
  },
});

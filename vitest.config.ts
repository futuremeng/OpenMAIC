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
    globalSetup: ['tests/build-local-parser.ts'],
    setupFiles: ['tests/setup-env.ts', 'tests/pg-contract-database.ts'],
    // 部分 persistence 用例的 beforeEach 要做 vi.resetModules 后的整链
    // 模块加载 + PGlite 冷启动,4 路并行的 CI 上 10 s 默认值会偶发判死
    // 钩子;给足 30 s,真挂死照样报。
    hookTimeout: 30_000,
    // jsdom 对 about:blank(不透明 origin)不给 localStorage/ sessionStorage——
    // 碰存储的测试(freshness-sync 等)需要真 origin。
    environmentOptions: {
      jsdom: { url: 'http://localhost' },
    },
  },
});

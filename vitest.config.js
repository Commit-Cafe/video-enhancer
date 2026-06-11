import { defineConfig } from 'vitest/config';

// We extend the existing Vite config so React plugin and the `@` alias
// keep working in tests. The only addition is the jsdom environment
// for files under test/ (renderer / hook tests need a DOM).
export default defineConfig({
  test: {
    environment: 'happy-dom',
    include: ['test/**/*.test.js'],
    setupFiles: ['./test/setup.js'],
  },
});

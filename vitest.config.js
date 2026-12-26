import { defineConfig } from 'vitest/config';

// Default environment is happy-dom so renderer/component tests (which need a
// DOM) work out of the box.
//
// Service / pure-logic tests that `require('fs')`, `require('child_process')`
// etc. can't run under happy-dom (Node built-ins get externalised for the
// browser and throw "No such built-in module: node:"). Those files opt out
// individually with a `// @vitest-environment node` pragma at the top —
// see test/settings.test.js. That pragma is the most reliable mechanism
// across vitest versions, so we don't rely on environmentMatchGlobs here.
export default defineConfig({
  test: {
    environment: 'happy-dom',
    include: ['test/**/*.test.js'],
    setupFiles: ['./test/setup.js'],
  },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // Keeps every test away from the real ~/.claude. Do not remove.
    setupFiles: ['./test/setup.ts'],
  },
});

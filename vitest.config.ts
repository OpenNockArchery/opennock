import { defineConfig } from 'vitest/config';
// Password hashing takes several seconds on GitHub's machines, close to the usual 5-second limit.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], environment: 'node', testTimeout: 20_000 } });

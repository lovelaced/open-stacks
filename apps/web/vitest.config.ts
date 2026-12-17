// Tests cover the site's plain functions and need none of the build's plugins.
import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });

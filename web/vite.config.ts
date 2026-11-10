/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// The API listens on :8080 and Vite serves on :5173, which are different
// origins, so every fetch would need CORS on the Go side.
//
// This proxy removes the problem rather than solving it: the browser only ever
// talks to :5173, so there is no cross-origin request and no preflight. See
// ADR-009 for why that was preferred to adding CORS middleware or a fifth Go
// dependency.
//
// The consequence to respect: the client must build **relative** URLs. Hardcode
// http://localhost:8080 anywhere in src/ and this proxy buys nothing, and the
// move to a reverse proxy or to serving the SPA from the Go binary stops being
// a config change.
//
// Hardcoded rather than read from an environment variable, which would mean
// `process` and therefore @types/node — a dependency for a knob nobody has
// asked for. Change it here if the API ever moves off 8080.
const API_TARGET = 'http://localhost:8080';

export default defineConfig({
  plugins: [react()],

  server: {
    proxy: {
      '/api': {
        target: API_TARGET,
        changeOrigin: true,
        // The Go routes are /v1/..., not /api/v1/..., so the prefix that marks
        // a request as "for the API" is stripped before forwarding.
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },

  test: {
    // Most tests here are pure functions and the fetch wrapper, which Node
    // 20+ provides natively, so `node` stays the default and they do not pay
    // jsdom's startup cost. The component tests opt in per file with a
    // `// @vitest-environment jsdom` docblock on their first line.
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});

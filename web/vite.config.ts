import { defineConfig } from 'vite';

// Served at jake.ie/trains: every asset and API URL lives under /trains/.
export default defineConfig({
  base: '/trains/',
  server: {
    port: 5173,
    // 3101 in dev, so it doesn't clash with the live container on 3100.
    proxy: { '/trains/api': 'http://127.0.0.1:3101' },
  },
});

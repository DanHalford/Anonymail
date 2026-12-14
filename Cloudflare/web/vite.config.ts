import { defineConfig } from 'vite';

// `npm run dev` here serves the page on :5173 and passes /api to `wrangler dev` on :8787.
export default defineConfig({
  server: { port: 5173, proxy: { '/api': 'http://localhost:8787' } },
});

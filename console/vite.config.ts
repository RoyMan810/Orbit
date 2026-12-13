import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const port = process.env.ORBIT_PORT ?? '8080';

export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': `http://127.0.0.1:${port}` } },
});

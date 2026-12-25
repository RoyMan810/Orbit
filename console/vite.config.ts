import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const port = process.env.ORBIT_PORT ?? '8080';

export default defineConfig({
  plugins: [react()],
  // @rjsf/core импортирует AJV для своих тестов; в консоли его нет: он требует eval, а CSP это запрещает
  resolve: { alias: { '@rjsf/validator-ajv8': fileURLToPath(new URL('./src/validator.ts', import.meta.url)) } },
  server: { proxy: { '/api': `http://127.0.0.1:${port}` } },
});

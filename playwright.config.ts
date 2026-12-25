import { defineConfig, devices } from '@playwright/test';

const port = 8899;

export default defineConfig({
  testDir: 'e2e',
  // не *.test.ts и не *.spec.ts: эти файлы не должен подхватывать Vitest
  testMatch: '*.e2e.ts',
  // один сервер с общим состоянием: тесты идут по порядку
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  timeout: 20_000,
  use: { ...devices['Desktop Chrome'], baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure' },
  webServer: {
    command: 'node e2e/server.ts',
    url: `http://127.0.0.1:${port}/api/health`,
    env: { E2E_PORT: String(port) },
    reuseExistingServer: false,
    stdout: 'pipe',
  },
});

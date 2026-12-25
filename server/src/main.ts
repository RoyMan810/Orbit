import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const app = await buildApp(config);
await app.listen({ host: config.host, port: config.port });
// первый процесс контейнера сигналы по умолчанию не получает: без этого docker stop ждал 10 с и убивал Orbit с открытой базой
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void app.close().finally(() => process.exit(0)));

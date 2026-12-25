import { chmodSync } from 'node:fs';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { msg } from './util.ts';

// база, ключи и копии не должны читаться другими пользователями сервера
process.umask(0o077);
const config = loadConfig();
const app = await buildApp(config);
// umask не меняет уже созданное: каталог прежних установок закрывается здесь
try {
  chmodSync(config.dataDir, 0o700);
} catch (e) {
  app.log.warn({ err: msg(e) }, 'права на каталог данных не изменены: проверьте, что он принадлежит пользователю Orbit (uid 10001)');
}
await app.listen({ host: config.host, port: config.port });
// первый процесс контейнера сигналы по умолчанию не получает: без этого docker stop ждал 10 с и убивал Orbit с открытой базой
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void app.close().finally(() => process.exit(0)));

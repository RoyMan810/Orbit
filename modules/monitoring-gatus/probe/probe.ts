// Точка входа пробы: настройки из окружения, остановка по SIGTERM. Логика в lib.ts.
import { startProbe } from './lib.ts';

const probe = await startProbe(process.env);
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void probe.close().then(() => process.exit(0)));

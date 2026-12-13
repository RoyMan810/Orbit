// Живой прогон прототипа: node --experimental-strip-types prototypes/m0/run.ts [--write]
import { KomodoClient } from './komodo.ts';
import { RemnawaveClient, redactInbound } from './remnawave.ts';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`Не задана переменная ${name}`);
  return v;
};

const komodo = new KomodoClient({
  baseUrl: env('KOMODO_URL'),
  apiKey: env('KOMODO_API_KEY'),
  apiSecret: env('KOMODO_API_SECRET'),
});
const rw = new RemnawaveClient({ baseUrl: env('RW_URL'), token: env('RW_TOKEN') });
const write = process.argv.includes('--write');

const servers = await komodo.listServers();
console.log(`Komodo: серверов ${servers.length}: ${servers.map((s) => s.name).join(', ')}`);

const term = await komodo.executeTerminal(env('KOMODO_SERVER'), 'uname -a');
console.log(`Terminal: код ${term.exitCode}, вывод: ${term.lines.join(' | ')}`);

const inbounds = await rw.listConfigProfiles();
console.log(`Remnawave: inbound ${inbounds.length}`);
console.log(JSON.stringify(redactInbound(inbounds.map((i) => ({ tag: i.tag, type: i.type, raw: i.rawInbound })))));

const sub = await rw.getSubscription(env('RW_MONITOR_SHORT_UUID'), 'json');
console.log(`Подписка json: ${sub.length} байт`);

if (write) {
  // Создающие вызовы: пока только отметка; параметры задаются под конкретный стенд
  // TODO: уточнить у заказчика имена/адреса для createStack, createNode, createUser
  console.log('--write: создающие вызовы не настроены (нужны параметры стенда)');
}

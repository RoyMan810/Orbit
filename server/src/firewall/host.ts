// Выполнение скриптов модуля-поставщика firewall на сервере через терминал Komodo.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StackApi } from '../komodo/client.ts';
import type { ModuleManifest, ModuleRegistry } from '../modules/registry.ts';
import { renderTemplate } from '../render/render.ts';
import type { Topology } from '../topology/types.ts';

/** Модуль-поставщик файрвола: provides с capability `firewall.*`; ядро команд UFW не знает. */
export const firewallProvider = (registry: ModuleRegistry): ModuleManifest | undefined =>
  registry.list().find((m) => m.provides?.some((p) => p.capability.startsWith('firewall.')));

/** Статический скрипт (read.sh) или шаблон Handlebars (*.hbs) поставщика. */
export function providerScript(registry: ModuleRegistry, m: ModuleManifest, name: string, ctx?: unknown): string {
  const file = join(registry.dirOf(m.id), 'templates', name);
  return name.endsWith('.hbs') ? renderTemplate(file, ctx) : readFileSync(file, 'utf8');
}

/**
 * Команда терминала: скрипт идёт в base64 (экранировать нечего). На контроллере periphery в контейнере и не видит ufw и systemd хоста:
 * скрипт выполняется в пространствах имён хоста через nsenter с образом самого periphery (`--entrypoint`: иначе образ печатает вывод update-ca-certificates).
 */
export function hostCommand(script: string, onController: boolean): string {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  // скрипт не из stdin: команда внутри скрипта, читающая stdin, не съест остаток скрипта.
  // И не аргументом bash -c: в скрипте бывают секреты, а аргументы процессов видны всем пользователям сервера
  if (!onController) return `bash <(echo ${b64} | base64 -d)`;
  return `IMG=$(docker inspect -f '{{.Image}}' $(hostname)); echo ${b64} | docker run --rm -i --privileged --pid=host --net=host --entrypoint nsenter "$IMG" -t 1 -m -u -n -i -- bash -c 'bash <(base64 -d) </dev/null'`;
}

/**
 * Терминалы Komodo: второй вызов в тот же терминал обрывает первую команду без вывода и кода выхода,
 * поэтому применение и подтверждение (сериализованы блокировкой apply), чтение и проверка снаружи идут в разные терминалы.
 */
export const TERMINAL = { apply: 'orbit-firewall', read: 'orbit-firewall-read', check: 'orbit-firewall-check' } as const;

/** Имя сервера Komodo совпадает с id топологии (как у шага reload). Ошибка запроса или exitCode null: исход неизвестен. */
export function runScript(client: Pick<StackApi, 'executeTerminal'>, t: Topology, server: string, script: string, terminal: string, timeoutMs?: number) {
  const onController = !!t.servers.find((s) => s.id === server)?.roles.includes('controller');
  return client.executeTerminal(server, hostCommand(script, onController), terminal, timeoutMs);
}

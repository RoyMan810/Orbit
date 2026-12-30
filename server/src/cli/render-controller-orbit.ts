// CLI: compose.yaml службы Orbit по шаблону installer/templates/orbit.compose.yaml, печатает в stdout. Общий для установщика и обновления контроллера.
// Установка: node server/src/cli/render-controller-orbit.ts --image <образ> --orbit-domain o.example.com [--komodo-domain k.example.com] --server-name ctl --cert-mode custom [--ca] [--no-ipv6] [--acme-email a@b.c --acme-server letsencrypt]
// Обновление: node server/src/cli/render-controller-orbit.ts --from /in/compose.yaml --image <новый образ>: все значения берутся из действующего файла.
// Добавленные администратором extra_hosts и environment переносятся; другие поля и тома сверх шаблона это отказ с названием поля.
// Значения, заданные самим шаблоном (порт, адрес Komodo, user и т. п.), берутся из нового шаблона. Каждое такое отличие печатается в stderr строкой
// «поле: было → стало» (значения в JSON, null: поля не было; похожее на секрет заменено на ***). Отличия image и ORBIT_IMAGE не печатаются.
// Комментарии действующего файла не переносятся.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isScalar, parse, parseDocument } from 'yaml';

const TEMPLATE = resolve(import.meta.dirname, '../../../installer/templates/orbit.compose.yaml');

// Значения подставляются в YAML текстом, поэтому набор символов каждого ограничен
const DOMAIN = /^[A-Za-z0-9.-]+$/;
const RULES = {
  ORBIT_IMAGE: /^[A-Za-z0-9./:_@-]+$/,
  ORBIT_DOMAIN: DOMAIN,
  KOMODO_DOMAIN: DOMAIN,
  SERVER_NAME: /^[a-z0-9-]*$/,
  CERT_MODE: /^(acme_http01|custom)?$/,
  ACME_EMAIL: /^[^"\\\s]*$/,
  ACME_SERVER: /^(letsencrypt|letsencrypt_test)?$/,
  IPV6: /^[01]$/,
};
type Values = Record<keyof typeof RULES, string>;
type Service = Record<string, unknown> & { environment?: Record<string, unknown>; volumes?: unknown[] };

function render(values: Values, ca: boolean, template: string): string {
  for (const [k, rule] of Object.entries(RULES)) if (!rule.test(values[k as keyof Values])) throw new Error(`некорректное значение ${k}: «${values[k as keyof Values]}»`);
  const all: Record<string, string> = {
    ...values,
    ORBIT_CA_ENV: ca ? '      NODE_EXTRA_CA_CERTS: /ca/ca.pem' : '',
    ORBIT_CA_VOLUME: ca ? '      - ./ca/ca.pem:/ca/ca.pem:ro' : '',
  };
  // как render в install.sh: концевые переводы строк шаблона заменяются одним
  return `${template.replace(/\n+$/, '').replace(/@@([A-Z0-9_]+)@@/g, (_, k: string) => {
    if (!(k in all)) throw new Error(`в шаблоне неизвестное поле @@${k}@@`);
    return all[k];
  })}\n`;
}

const SECRET_NAME = /PASSWORD|SECRET|TOKEN|KEY|PRIVATE|CREDENTIAL|AUTH/i;
const URL_WITH_PASSWORD = /\/\/[^/@\s]*:[^/@\s]*@/;

/** Значения службы, заданные шаблоном и отличающиеся в действующем файле. */
function differences(old: Service, next: Service): string[] {
  const show = (name: string, v: unknown) => (v === undefined ? 'null' : SECRET_NAME.test(name) || URL_WITH_PASSWORD.test(String(v)) ? '***' : JSON.stringify(v));
  const line = (path: string, name: string, was: unknown, now: unknown) => (JSON.stringify(was) === JSON.stringify(now) ? [] : [`${path}: ${show(name, was)} → ${show(name, now)}`]);
  return [
    ...Object.keys(next).filter((k) => !['image', 'environment', 'volumes'].includes(k)).flatMap((k) => line(`services.orbit.${k}`, k, old[k], next[k])),
    ...Object.keys(next.environment!).filter((k) => k !== 'ORBIT_IMAGE').flatMap((k) => line(`services.orbit.environment.${k}`, k, old.environment![k], next.environment![k])),
    ...(next.volumes ?? []).filter((v) => !old.volumes?.includes(v)).flatMap((v) => line('services.orbit.volumes', 'volumes', undefined, v)),
  ];
}

function fromExisting(file: string, image: string, template: string, warn: (line: string) => void): string {
  // failsafe: каждый скаляр остаётся исходным текстом, числа не искажаются (0777, 1.10, длинные идентификаторы)
  const source = parseDocument(readFileSync(file, 'utf8'), { schema: 'failsafe' });
  if (source.errors.length) throw new Error(`${file}: ${source.errors[0].message}`);
  const doc = source.toJS() as { services?: Record<string, Service> } | null;
  const old = doc?.services?.orbit;
  const env = old?.environment;
  if (!old || !env || Array.isArray(env)) throw new Error(`${file}: нет services.orbit с environment в виде «КЛЮЧ: значение»`);
  // убранный параметр прежней установки: иначе переехал бы в новый файл как добавленный администратором
  if (env.ORBIT_ADMIN_ALLOW !== undefined) {
    warn(`services.orbit.environment.ORBIT_ADMIN_ALLOW: ${JSON.stringify(env.ORBIT_ADMIN_ALLOW)} → null`);
    delete env.ORBIT_ADMIN_ALLOW;
  }
  const get = (k: string, fallback = '') => String(env[k] ?? fallback);
  const out = render({
    ORBIT_IMAGE: image,
    ORBIT_DOMAIN: get('ORBIT_DOMAIN'),
    KOMODO_DOMAIN: get('KOMODO_PUBLIC_URL').replace(/^https:\/\//, ''),
    SERVER_NAME: get('ORBIT_CONTROLLER_SERVER'),
    CERT_MODE: get('ORBIT_CERT_MODE'),
    ACME_EMAIL: get('ORBIT_ACME_EMAIL'),
    ACME_SERVER: get('ORBIT_ACME_SERVER'),
    IPV6: get('ORBIT_IPV6', '1'),
  }, env.NODE_EXTRA_CA_CERTS === '/ca/ca.pem', template);

  const next = (parse(out, { schema: 'failsafe' }) as { services: { orbit: Service } }).services.orbit;
  const unknown = [
    ...Object.keys(doc!).filter((k) => k !== 'services'),
    ...Object.keys(doc!.services!).filter((k) => k !== 'orbit').map((k) => `services.${k}`),
    ...Object.keys(old).filter((k) => !(k in next) && k !== 'extra_hosts').map((k) => `services.orbit.${k}`),
    ...(old.volumes ?? []).filter((v) => !next.volumes?.includes(v)).map((v) => `services.orbit.volumes: ${JSON.stringify(v)}`),
    ...Object.keys(env).filter((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).map((k) => `services.orbit.environment.${k}`),
  ];
  if (unknown.length) throw new Error(`в ${file} есть то, чего нет в шаблоне и что пропало бы: ${unknown.join(', ')}. Уберите это из файла и повторите`);

  for (const line of differences(old, next)) warn(line);
  // значение без кавычек пишется как было, остальное как JSON (допустимый YAML в одну строку)
  const written = (k: string) => {
    const node = source.getIn(['services', 'orbit', 'environment', k], true);
    return isScalar(node) && node.type === 'PLAIN' && !node.tag ? (node.source ?? '') : JSON.stringify(env[k]);
  };
  const extraEnv = Object.keys(env).filter((k) => !(k in next.environment!)).map((k) => `      ${k}: ${written(k)}\n`).join('');
  const hosts = old.extra_hosts === undefined || 'extra_hosts' in next ? '' : `    extra_hosts: ${JSON.stringify(old.extra_hosts)}\n`;
  return out.replace(/^ {4}environment:\n/m, () => `${hosts}    environment:\n${extraEnv}`);
}

export function renderControllerOrbit(argv: string[], templateFile = TEMPLATE, warn: (line: string) => void = console.error): string {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      from: { type: 'string' }, image: { type: 'string' }, 'orbit-domain': { type: 'string' }, 'komodo-domain': { type: 'string' },
      'server-name': { type: 'string' }, 'cert-mode': { type: 'string' }, 'acme-email': { type: 'string' }, 'acme-server': { type: 'string' }, ca: { type: 'boolean' }, 'no-ipv6': { type: 'boolean' },
    },
  });
  if (!v.image) throw new Error('не задан --image');
  const template = readFileSync(templateFile, 'utf8');
  if (v.from) {
    const extra = Object.keys(v).filter((k) => k !== 'from' && k !== 'image');
    if (extra.length) throw new Error(`с --from задаётся только --image, лишнее: --${extra.join(', --')}`);
    return fromExisting(v.from, v.image, template, warn);
  }
  for (const k of ['orbit-domain', 'server-name'] as const) if (!v[k]) throw new Error(`не задан --${k}`);
  return render({
    ORBIT_IMAGE: v.image,
    ORBIT_DOMAIN: v['orbit-domain']!,
    KOMODO_DOMAIN: v['komodo-domain'] ?? v['orbit-domain']!,
    SERVER_NAME: v['server-name']!,
    CERT_MODE: v['cert-mode'] ?? '',
    ACME_EMAIL: v['acme-email'] ?? '',
    ACME_SERVER: v['acme-server'] ?? '',
    IPV6: v['no-ipv6'] ? '0' : '1',
  }, !!v.ca, template);
}

if (import.meta.main) {
  try {
    process.stdout.write(renderControllerOrbit(process.argv.slice(2)));
  } catch (e) {
    console.error(`Ошибка: ${(e as Error).message}`);
    process.exit(1);
  }
}

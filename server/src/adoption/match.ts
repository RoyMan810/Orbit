// Сопоставление контейнеров с ролями по detect модуля: общая часть хуков discover. Имён проектов здесь нет.
// Распознавание только по образу или метке source, никогда по каталогу, имени проекта или контейнера.
import type { DetectRole, DetectSpec } from '../modules/registry.ts';
import type { LockImage } from '../updates/pins.ts';
import type { Container, Inventory } from './inventory.ts';

export interface FoundRole {
  /** null: контейнер запущен без compose. */
  project: string | null;
  role: string;
  /** Контейнер роли и спутники из того же проекта (БД, кэш). */
  containers: string[];
  image: string;
  /** null: неизвестно. */
  version: string | null;
  version_from: 'env' | 'label' | 'tag' | 'digest' | null;
  floating: boolean;
  /** Образ собран на сервере. */
  built: boolean;
  data: {
    database: { container: string; database: string; user: string; image: string } | null;
    /** Для topology adopted.roles[].paths: имя из detect.paths и .env -> путь на хосте. */
    paths: Record<string, string>;
    /** Тома Docker и каталоги хоста с записью из реальных монтирований всех контейнеров роли. */
    volumes: string[];
    binds: string[];
  };
  /** Отличия от инструкции: на уровень распознавания не влияют. */
  differences: string[];
  /** Причины «частично». */
  partial: string[];
}

/** Репозиторий и тег образа без docker.io, library и digest. */
export function imageRef(ref: string): { repo: string; tag: string; pinned: boolean } {
  const [name, digest] = ref.split('@');
  const colon = name.lastIndexOf(':');
  const tagged = colon > name.lastIndexOf('/');
  const repo = (tagged ? name.slice(0, colon) : name).toLowerCase().replace(/^(docker\.io|index\.docker\.io)\//, '').replace(/^library\//, '');
  return { repo, tag: tagged ? name.slice(colon + 1) : '', pinned: !!digest };
}

/** Домены сайтов nginx и Caddy, все запросы которых идут на этот контейнер: по его имени, службе compose или опубликованному порту. */
export function domainsOf(inv: Inventory, name: string): string[] {
  // имя службы годится, только если веб-сервер из того же compose-проекта: в другом проекте служба может называться так же
  const leads = (c: Container, project: string | undefined, host: string, port: string) =>
    host === c.name || (!!project && project === c.compose?.project && host === c.compose.service) || (/^(127\.0\.0\.1|localhost)$/.test(host) && c.ports.some((p) => String(p.host_port) === port));
  const targets = (s: Inventory['sites'][number]) => new Set(s.proxy.flatMap((target) => {
    const [, host, port = ''] = /^(?:https?:\/\/)?([^/:]+)(?::(\d+))?/.exec(target) ?? [];
    if (host === undefined) return [];
    const project = inv.containers.find((x) => x.id === s.source)?.compose?.project;
    const up = inv.upstreams.find((u) => u.source === s.source && u.name === host);
    const at = up ? up.servers.map((x) => x.split(':') as [string, string]) : [[host, port] as [string, string]];
    return inv.containers.filter((c) => at.some(([h, p]) => leads(c, project, h, p))).map((c) => c.name);
  }));
  // сайт со статикой или с несколькими контейнерами (кабинет, который шлёт /api/ боту) чей, не ясно: домен введёт администратор
  const domains = inv.sites.filter((s) => {
    const to = targets(s);
    return !s.stream && to.size === 1 && to.has(name) && !inv.static_files.some((f) => f.source === s.source && f.root === s.root);
  }).flatMap((s) => s.server_names);
  return [...new Set(domains)].filter((d) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(d));
}

const VERSION = /^v?(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$/;

function versionOf(c: Container, spec: DetectRole, lock: LockImage[]): Pick<FoundRole, 'version' | 'version_from'> {
  const digests = lock.filter((l) => c.repo_digests.some((d) => d.endsWith(`@${l.digest}`) && imageRef(d).repo === imageRef(l.image).repo));
  const candidates: [FoundRole['version_from'], string | undefined][] = [
    ['env', spec.version_env ? c.env[spec.version_env] : undefined],
    ['label', c.version_label],
    ['tag', imageRef(c.image).tag],
    ['digest', digests[0]?.tag],
  ];
  for (const [from, v] of candidates) {
    const m = VERSION.exec(v ?? '');
    if (m) return { version: m[1], version_from: from };
  }
  return { version: null, version_from: null };
}

const matches = (c: Container, images: string[], sources: string[] = []) =>
  images.includes(imageRef(c.image).repo) || sources.some((s) => s.toLowerCase() === c.source_label.toLowerCase());

/** Данные PostgreSQL на томе Docker с именем, как в официальных compose. */
function pgStandard(c: Container): boolean {
  const data = c.mounts.filter((m) => m.destination.startsWith('/var/lib/postgresql'));
  return data.length > 0 && data.every((m) => m.type === 'volume' && !/^[0-9a-f]{64}$/.test(m.name));
}

export function matchRoles(inv: Inventory, detect: DetectSpec, lock: LockImage[]): FoundRole[] {
  return Object.entries(detect.roles).flatMap(([role, spec]) =>
    inv.containers.filter((c) => matches(c, spec.images, spec.sources)).map((main): FoundRole => {
      const project = main.compose?.project ?? null;
      const peers = project === null ? [] : inv.containers.filter((c) => c !== main && c.compose?.project === project);
      const containers = [main];
      const partial: string[] = [];
      const differences: string[] = [];
      let database: FoundRole['data']['database'] = null;
      for (const comp of spec.companions ?? []) {
        const found = peers.filter((c) => matches(c, comp.images));
        containers.push(...found);
        if (comp.kind !== 'postgres') {
          if (comp.required && !found.length) partial.push(`в проекте нет ожидаемого контейнера ${comp.images[0]}`);
          continue;
        }
        if (!found.length) {
          if (comp.required) partial.push('в проекте нет PostgreSQL: внешняя БД или другой проект');
        } else if (found.length > 1) partial.push(`в проекте несколько контейнеров PostgreSQL: ${found.map((c) => c.name).join(', ')}`);
        else {
          const [db] = found;
          // умолчания официального образа postgres: пользователь postgres, база по имени пользователя
          const user = db.env.POSTGRES_USER || 'postgres';
          const created = db.env.POSTGRES_DB || user;
          // копия снимается с базы, с которой работает приложение: POSTGRES_DB действует только при создании тома
          const seen = (spec.database_env ?? []).map((n) => main.env[n]).find(Boolean) ?? created;
          const used = seen === '?' ? created : seen;
          if (seen === '?') differences.push(`имя базы в адресе приложения не разобрано, взято из контейнера ${db.name}: ${created}. Сверьте его: с этой базы снимаются копии`);
          database = { container: db.name, user, database: used, image: db.image };
          if (used !== created) differences.push(`приложение работает с базой ${used}, а POSTGRES_DB контейнера ${db.name}: ${created}`);
          if (!pgStandard(db)) partial.push(`данные PostgreSQL (${db.name}) не на именованном томе Docker`);
        }
      }
      const mounts = containers.flatMap((c) => c.mounts).filter((m) => m.rw);
      const uniq = (xs: string[]) => [...new Set(xs)].sort();
      const built = !!main.compose && imageRef(main.image).repo === `${project}-${main.compose.service}`;
      const ref = imageRef(main.image);
      const floating = !built && !ref.pinned && !VERSION.test(ref.tag);
      const version = versionOf(main, spec, lock);
      if (floating) differences.push(`плавающий тег: ${main.image}`);
      if (built) differences.push('образ собран на сервере');
      if (version.version === null) differences.push('версию определить не удалось');
      const paths: Record<string, string> = {};
      for (const [name, destination] of Object.entries(spec.paths ?? {})) {
        const m = main.mounts.find((x) => x.destination === destination);
        if (m?.type === 'bind') paths[name] = m.source;
        else if (m) differences.push(`каталог ${destination} на томе Docker: в бэкап Orbit не попадёт`);
      }
      const env = main.compose && `${main.compose.working_dir}/.env`;
      // null: файла нет
      if (env && inv.dirs[main.compose!.working_dir]?.files[env]) paths['.env'] = env;
      if (main.status !== 'running') differences.push(`контейнер ${main.name} не запущен (${main.status})`);
      if (main.compose) {
        if (main.compose.files.length > 1) differences.push(`несколько compose-файлов: ${main.compose.files.join(', ')}`);
        const dir = inv.dirs[main.compose.working_dir];
        if (dir?.git_error) differences.push('состояние клона git определить не удалось');
        if (dir?.git && !dir.git.exact_tag) differences.push(`клон git не на теге (${dir.git.describe})`);
        if (dir?.git?.modified.length) differences.push(`изменены файлы клона: ${dir.git.modified.join(', ')}`);
      }
      return {
        project,
        role,
        containers: containers.map((c) => c.name),
        image: main.image,
        ...version,
        floating,
        built,
        data: {
          database,
          paths,
          volumes: uniq(mounts.filter((m) => m.type === 'volume').map((m) => m.name)),
          binds: uniq(mounts.filter((m) => m.type === 'bind').map((m) => m.source)),
        },
        differences,
        partial,
      };
    }),
  );
}

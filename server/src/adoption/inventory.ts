// Разбор вывода read.sh в Inventory. Любая неожиданность = ошибка: «не удалось проверить», а не «ничего нет».

export interface Mount { type: string; name: string; source: string; destination: string; rw: boolean }
export interface PublishedPort { port: number; proto: string; host_ip: string; host_port: number }
export interface Container {
  id: string;
  name: string;
  image: string;
  image_id: string;
  created: string;
  started: string;
  status: string;
  health: string;
  restarts: number;
  network_mode: string;
  ports: PublishedPort[];
  mounts: Mount[];
  compose: { project: string; service: string; files: string[]; working_dir: string } | null;
  version_label: string;
  source_label: string;
  repo_digests: string[];
  /** Имена из detect.public_env модулей; у адреса базы из database_env здесь только её имя, «?»: не разобрано. */
  env: Record<string, string>;
}
export interface ProjectDir {
  /** Хеши с солью compose-файлов и .env; null: файла нет. */
  files: Record<string, string | null>;
  /** Имя переменной .env -> хеш значения с солью. */
  dotenv: Record<string, string>;
  /** null: каталог не клон git или git не сработал (git_error). */
  git: { describe: string; exact_tag: string | null; modified: string[] } | null;
  git_error: boolean;
}
export interface Site {
  /** 'host' или id контейнера, в который смонтирован файл. */
  source: string;
  file: string;
  stream: boolean;
  listen: string[];
  server_names: string[];
  root: string | null;
  proxy: string[];
}
export interface Inventory {
  docker: { engine: string; compose: string };
  compose_projects: { name: string; status: string }[];
  containers: Container[];
  dirs: Record<string, ProjectDir>;
  listeners: { port: number; address: string; process: string; container_id: string | null }[];
  sites: Site[];
  upstreams: { source: string; name: string; servers: string[] }[];
  /** map по $ssl_preread_server_name: variable — куда записывается выбор (его использует proxy_pass stream-сайта). */
  sni_map: { source: string; variable: string; name: string; target: string }[];
  static_files: { source: string; root: string; file: string }[];
}

const SECTIONS = ['docker', 'projects', 'containers', 'env', 'images', 'files', 'dotenv', 'git', 'listen', 'web', 'static', 'end'] as const;
type Section = (typeof SECTIONS)[number];
/** Первая строка для человека, вторую консоль прячет под «Подробности» (ErrorText). */
const cut = (raw: string) => new Error(`Ответ сервера пришёл не полностью, прочитайте ещё раз\n${raw}`);

function split(raw: string): Record<Section, string[]> {
  const out = {} as Record<Section, string[]>;
  let cur: string[] | null = null;
  let next = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('### orbit:')) {
      const name = line.slice('### orbit:'.length).trim() as Section;
      if (name !== SECTIONS[next]) throw cut(`неожиданная секция ${name}`);
      next++;
      cur = out[name] = [];
    } else if (line !== '') {
      if (next === SECTIONS.length) throw new Error('вывод после конца');
      // строки до первой секции (приглашение терминала) пропускаются
      cur?.push(line);
    }
  }
  if (next !== SECTIONS.length) throw cut('нет «### orbit:end»');
  return out;
}

function fields(line: string, n: number): string[] {
  const f = line.split('\t');
  if (f.length !== n) throw new Error(`строка неверной формы: ${line.slice(0, 80)}`);
  return f;
}

function container(line: string): Container {
  const c = JSON.parse(line) as Omit<Container, 'ports' | 'compose' | 'repo_digests' | 'env'> & {
    ports: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
    project: string;
    service: string;
    files: string;
    dir: string;
  };
  if (![c.id, c.name, c.image].every((x) => typeof x === 'string' && x) || !Array.isArray(c.mounts)) throw new Error('описание контейнера неполно');
  const { project, service, files, dir, ports, ...rest } = c;
  return {
    ...rest,
    name: c.name.replace(/^\//, ''),
    ports: Object.entries(ports ?? {}).flatMap(([key, binds]) => {
      const [port, proto] = key.split('/');
      return (binds ?? []).map((b) => ({ port: Number(port), proto, host_ip: b.HostIp, host_port: Number(b.HostPort) }));
    }),
    compose: project ? { project, service, files: files.split(',').filter(Boolean), working_dir: dir } : null,
    repo_digests: [],
    env: {},
  };
}

export function parseInventory(raw: string): Inventory {
  const s = split(raw);
  const value = (prefix: string) => {
    const line = s.docker.find((l) => l.startsWith(`${prefix} `));
    if (!line) throw new Error(`нет версии ${prefix}`);
    return line.slice(prefix.length + 1);
  };
  const projects = JSON.parse(s.projects.join('\n')) as { Name: string; Status: string }[];
  if (!Array.isArray(projects)) throw new Error('docker compose ls: не список');
  const containers = s.containers.map(container);
  const byId = new Map(containers.map((c) => [c.id, c]));
  for (const line of s.env) {
    const [id, name, v] = fields(line, 3);
    const c = byId.get(id);
    if (c) c.env[name] = v;
  }
  for (const line of s.images) {
    const [image, digests] = fields(line, 2);
    for (const c of containers) if (c.image_id === image) c.repo_digests = (JSON.parse(digests) as string[] | null) ?? [];
  }

  // без прототипа: имена приходят с сервера, ключ __proto__ испортил бы Object.prototype
  const dirs: Record<string, ProjectDir> = Object.create(null) as Record<string, ProjectDir>;
  const dirOf = (d: string) => (dirs[d] ??= { files: Object.create(null) as ProjectDir['files'], dotenv: Object.create(null) as ProjectDir['dotenv'], git: null, git_error: false });
  for (const line of s.files) {
    const [d, file, hash] = fields(line, 3);
    dirOf(d).files[file] = hash === '-' ? null : hash;
  }
  // повтор ключа: действует последний, как в compose
  for (const line of s.dotenv) {
    const [d, name, hash] = fields(line, 3);
    dirOf(d).dotenv[name] = hash;
  }
  for (const line of s.git) {
    const [d, kind, a, b] = line.split('\t');
    if (kind === 'unknown') dirOf(d).git_error = true;
    else if (kind === 'ref') dirOf(d).git = { describe: a, exact_tag: b || null, modified: [] };
    else if (kind === 'M' && dirs[d]?.git) dirs[d].git.modified.push(a);
    else throw new Error('секция git неверной формы');
  }

  const listeners = s.listen.map((line) => {
    const [port, address, process, id] = fields(line, 4);
    return { port: Number(port), address, process, container_id: id || null };
  });

  const sites: Site[] = [];
  const upstreams: Inventory['upstreams'] = [];
  const sni_map: Inventory['sni_map'] = [];
  // блоки upstream и server не вложены друг в друга, поэтому открытый блок всегда один
  let site: Site | null = null;
  let up: Inventory['upstreams'][number] | null = null;
  for (const line of s.web) {
    const [source, file, directive, ...args] = line.split('\t');
    if (directive === 'server') sites.push((site = { source, file, stream: args[0] === 'stream', listen: [], server_names: [], root: null, proxy: [] }));
    else if (directive === 'upstream') upstreams.push((up = { source, name: args[0], servers: [] }));
    else if (directive === 'end') site = up = null;
    else if (directive === 'upstream_server') up?.servers.push(args[0]);
    else if (directive === 'map') sni_map.push({ source, variable: args[0], name: args[1], target: args[2] });
    else if (directive === 'listen') site?.listen.push(args.join(' '));
    else if (directive === 'server_name') site?.server_names.push(...args);
    else if (directive === 'root') {
      // root уровня http вне сайта тоже проверяется на статику, но сайтом не является
      if (site) site.root ??= args[0];
    } else if (directive === 'proxy_pass') site?.proxy.push(args[0]);
    else throw new Error(`секция web: неизвестная директива ${directive}`);
  }

  return {
    docker: { engine: value('engine'), compose: value('compose') },
    compose_projects: projects.map((p) => ({ name: p.Name, status: p.Status })),
    containers,
    dirs,
    listeners,
    sites,
    upstreams,
    sni_map,
    static_files: s.static.map((line) => {
      const [source, root, file] = fields(line, 3);
      return { source, root, file };
    }),
  };
}

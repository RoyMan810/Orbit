// Проба каскада Orbit (ADR 0006, CR-28 п. 7). Node без зависимостей, Xray берётся из образа.
// Режимы: point (C2 и сервис IP на точке наблюдения) и entry (C1 на ноде-входе связи).
// Ни URL подписки, ни ключи Xray не попадают в лог и в ответ: сообщения собираются здесь из кодов ошибок.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttp, type Server } from 'node:http';
import { connect, createServer as createTcp, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type CheckStatus = 'ok' | 'fail' | 'skipped';
export interface CheckResult {
  status: CheckStatus;
  message: string;
  latency_ms: number | null;
  checked_at: string;
}
export type StatusDoc = Record<string, { c1?: CheckResult; c2?: CheckResult }>;

/** Цель пробы. C1 (entry) читает from, protocol, bridge_host, bridge_port; C2 (point) читает entry_address, subscription_url, expected_exit_ip. */
export interface Target {
  link: string;
  from: string;
  protocol: 'vless' | 'hysteria2';
  entry_address: string;
  bridge_host: string;
  bridge_port: number;
  subscription_url?: string;
  expected_exit_ip?: string;
  /** C2 не проверяется, причина для ответа: остальных полей цели может не быть. */
  skip?: string;
}

const nowIso = () => new Date().toISOString();
const result = (status: CheckStatus, message: string, latency_ms: number | null = null): CheckResult => ({ status, message, latency_ms, checked_at: nowIso() });
/** Конфигов подписки на одну связь; больше не проверяется. */
const MAX_ENTRIES = 20;
const errCode = (e: unknown): string => {
  const x = e as { code?: string; cause?: { code?: string }; name?: string };
  return x?.cause?.code ?? x?.code ?? x?.name ?? 'error';
};

// ---------------------------------------------------------------- цели

/** PROBE_TARGETS: JSON-массив или его base64 (base64 безопаснее в .env). Негодное целиком значение: ошибка; негодная запись пропускается с onSkip (сообщение без значений полей). */
export function parseTargets(raw: string | undefined, mode: 'point' | 'entry', onSkip: (message: string) => void = () => {}): Target[] {
  const text = (raw ?? '').trim();
  if (!text) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(text.startsWith('[') ? text : Buffer.from(text, 'base64').toString('utf8'));
  } catch {
    throw new Error('PROBE_TARGETS: не JSON и не base64 от JSON');
  }
  if (!Array.isArray(arr)) throw new Error('PROBE_TARGETS: ожидается массив');
  const str = (x: unknown) => typeof x === 'string' && x.length > 0;
  const out: Target[] = [];
  arr.forEach((t: Record<string, unknown>, i) => {
    const bad = (f: string) => new Error(`PROBE_TARGETS[${i}]: поле ${f} отсутствует или неверно`);
    try {
    if (!str(t?.link) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(t.link as string)) throw bad('link');
    if (t.protocol !== 'vless' && t.protocol !== 'hysteria2') throw bad('protocol');
    if (mode === 'entry') {
      if (!str(t.from)) throw bad('from');
      if (!str(t.bridge_host)) throw bad('bridge_host');
      if (!Number.isInteger(t.bridge_port) || (t.bridge_port as number) < 1 || (t.bridge_port as number) > 65535) throw bad('bridge_port');
    } else if (!str(t.skip)) {
      for (const f of ['entry_address', 'subscription_url', 'expected_exit_ip']) if (!str(t[f])) throw bad(f);
    }
    out.push(t as unknown as Target);
    } catch (e) {
      onSkip(`${(e as Error).message}, запись пропущена`);
    }
  });
  return out;
}

// ---------------------------------------------------------------- конфигурация Xray из подписки /json

interface Outbound {
  tag?: string;
  protocol?: string;
  settings?: { address?: unknown; port?: unknown; vnext?: { address?: unknown; port?: unknown }[]; servers?: { address?: unknown; port?: unknown }[]; version?: unknown };
  streamSettings?: { network?: unknown };
  [k: string]: unknown;
}
export interface Entry {
  /** Все outbound исходного конфига; нужный отмечен outboundIndex. */
  outbounds: Outbound[];
  outboundIndex: number;
  protocol: string;
  host: string;
  port: number | null;
  /** Hysteria 2 идёт по UDP: проверка доступности TCP-портом не годится. */
  udp: boolean;
}

const hosts = (o: Outbound): { address: string; port: number | null }[] => {
  const s = o.settings ?? {};
  const from = (x: { address?: unknown; port?: unknown }) => (typeof x.address === 'string' ? [{ address: x.address, port: typeof x.port === 'number' ? x.port : null }] : []);
  return [...from(s), ...(s.vnext ?? []).flatMap(from), ...(s.servers ?? []).flatMap(from)];
};

/** Конфиги подписки, где outbound ведёт на адрес ноды-входа (плоская форма, vnext, servers). Остальные пропускаются. */
export function selectEntries(subscription: unknown, entryAddress: string): Entry[] {
  const configs = Array.isArray(subscription) ? subscription : subscription && typeof subscription === 'object' ? [subscription] : [];
  const want = entryAddress.toLowerCase();
  const out: Entry[] = [];
  for (const c of configs as { outbounds?: Outbound[] }[]) {
    const outbounds = Array.isArray(c?.outbounds) ? c.outbounds : [];
    const idx = outbounds.findIndex((o) => hosts(o).some((h) => h.address.toLowerCase() === want));
    if (idx < 0) continue;
    const o = outbounds[idx];
    const h = hosts(o).find((x) => x.address.toLowerCase() === want)!;
    out.push({
      outbounds,
      outboundIndex: idx,
      protocol: String(o.protocol ?? 'unknown'),
      host: h.address,
      port: h.port,
      udp: o.protocol === 'hysteria' || o.settings?.version === 2 || o.streamSettings?.network === 'hysteria',
    });
  }
  return out;
}

/** Конфиг Xray для одного входа: inbounds заменены одним socks на 127.0.0.1:<port>, логи выключены, маршрут только в нужный outbound. */
export function xrayConfig(entry: Entry, port: number): Record<string, unknown> {
  const tag = entry.outbounds[entry.outboundIndex].tag || 'orbit-probe-out';
  return {
    log: { loglevel: 'none' },
    inbounds: [{ tag: 'orbit-probe-in', listen: '127.0.0.1', port, protocol: 'socks', settings: { auth: 'noauth', udp: false } }],
    outbounds: entry.outbounds.map((o, i) => (i === entry.outboundIndex ? { ...o, tag } : o)),
    routing: { domainStrategy: 'AsIs', rules: [{ type: 'field', inboundTag: ['orbit-probe-in'], outboundTag: tag }] },
  };
}

// ---------------------------------------------------------------- сеть

/** Канон адреса: без скобок, IPv6 в сжатой нижней форме, ::ffff:a.b.c.d как IPv4; не IP возвращается как есть. */
export function normalizeIp(raw: string): string {
  const s = raw.trim().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (mapped) return mapped[1];
  if (isIP(s) === 6) return new URL(`http://[${s}]`).hostname.slice(1, -1);
  return s;
}

function ipv6Bytes(canon: string): Buffer {
  const [h, t] = canon.split('::');
  const head = h ? h.split(':') : [];
  const tail = t === undefined ? [] : t ? t.split(':') : [];
  const groups = t === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  return Buffer.from(groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 255]; }));
}

export function tcpConnect(host: string, port: number, timeoutMs: number): Promise<{ ms: number }> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const s = connect({ host, port, timeout: timeoutMs });
    s.once('connect', () => { s.destroy(); resolve({ ms: Date.now() - t0 }); });
    s.once('timeout', () => { s.destroy(); reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })); });
    s.once('error', (e) => { s.destroy(); reject(e); });
  });
}

export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createTcp();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });

/** HTTP/1.0 GET через socks5 на 127.0.0.1:<socksPort> (без авторизации). */
export function socksGet(socksPort: number, host: string, port: number, path: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = connect(socksPort, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let stage = 0; // 0 приветствие, 1 ответ на CONNECT, 2 HTTP
    let finished = false;
    const finish = (e?: Error, r?: { status: number; body: string }) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      sock.destroy();
      if (e) reject(e);
      else resolve(r!);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
    sock.on('error', (e) => finish(e));
    sock.on('connect', () => sock.write(Buffer.from([5, 1, 0])));
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2) {
        if (buf[0] !== 5 || buf[1] !== 0) return finish(Object.assign(new Error('socks'), { code: 'SOCKS_AUTH' }));
        buf = buf.subarray(2);
        stage = 1;
        const h = normalizeIp(host);
        const ip = isIP(h);
        const addr = ip === 4 ? Buffer.from([1, ...h.split('.').map(Number)]) : ip === 6 ? Buffer.concat([Buffer.from([4]), ipv6Bytes(h)]) : Buffer.concat([Buffer.from([3, Buffer.byteLength(h)]), Buffer.from(h)]);
        sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 255])]));
      }
      if (stage === 1 && buf.length >= 4) {
        const len = buf[3] === 1 ? 10 : buf[3] === 4 ? 22 : buf[3] === 3 && buf.length >= 5 ? 7 + buf[4] : 0;
        if (!len || buf.length < len) return;
        if (buf[1] !== 0) return finish(Object.assign(new Error('socks'), { code: `SOCKS_REP_${buf[1]}` }));
        buf = buf.subarray(len);
        stage = 2;
        sock.write(`GET ${path} HTTP/1.0\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      }
    });
    sock.on('close', () => {
      if (stage < 2) return finish(Object.assign(new Error('closed'), { code: 'ECONNRESET' }));
      const text = buf.toString('utf8');
      const m = /^HTTP\/1\.[01] (\d{3})[^\r\n]*\r\n[\s\S]*?\r\n\r\n([\s\S]*)$/.exec(text);
      if (!m) return finish(Object.assign(new Error('http'), { code: 'BAD_RESPONSE' }));
      finish(undefined, { status: Number(m[1]), body: m[2] });
    });
  });
}

/** Частные и служебные IPv4: freedom Xray такие адреса блокирует (стенд, X3). */
export function isPrivateIPv4(a: string): boolean {
  if (isIP(a) !== 4) return false;
  const [x, y] = a.split('.').map(Number);
  return x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127);
}

// ---------------------------------------------------------------- проверки

/** SIGTERM, ожидание выхода до graceMs, затем SIGKILL: порт socks не должен оставаться занятым. */
async function stopChild(child: ReturnType<typeof spawn>, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise<void>((r) => child.once('exit', () => r()));
  child.kill('SIGTERM');
  const timer = new Promise<'late'>((r) => setTimeout(() => r('late'), graceMs).unref());
  if ((await Promise.race([done, timer])) === 'late') {
    child.kill('SIGKILL');
    await done;
  }
}

export interface ProbeOptions {
  killGraceMs: number;
  xray: string;
  c1TimeoutMs: number;
  c2TimeoutMs: number;
  /** Адрес и порт сервиса IP этой точки, как их видит нода-выход. */
  ipHost: string;
  ipPort: number;
}

/** C1: TCP до bridge-порта ноды-выхода с ноды-входа. Hysteria 2 (UDP) пропускается. */
export async function checkC1(t: Target, o: Pick<ProbeOptions, 'c1TimeoutMs'>): Promise<CheckResult> {
  if (t.protocol === 'hysteria2') return result('skipped', 'Hysteria 2 идёт по UDP: C1 не проверяется');
  try {
    const { ms } = await tcpConnect(t.bridge_host, t.bridge_port, o.c1TimeoutMs);
    return result('ok', `TCP до ${t.bridge_host}:${t.bridge_port}`, ms);
  } catch (e) {
    return result('fail', `TCP до ${t.bridge_host}:${t.bridge_port} не прошёл: ${errCode(e)}`);
  }
}

/** Порты Xray, запущенных сейчас этой пробой. */
const busyPorts = new Set<number>();

async function runEntry(entry: Entry, expectedIp: string, o: ProbeOptions): Promise<CheckResult> {
  const label = entry.protocol;
  // доступность узла-входа: по UDP её нечем проверить, такие конфиги идут сразу в Xray
  if (!entry.udp && entry.port) {
    try {
      await tcpConnect(entry.host, entry.port, 3000);
    } catch (e) {
      return result('skipped', `${label}: узел-вход ${entry.host}:${entry.port} недоступен (${errCode(e)})`);
    }
  }
  // freePort закрывает сокет до запуска Xray: параллельный запуск мог бы получить тот же порт и проверить чужой Xray
  let port = await freePort();
  while (busyPorts.has(port)) port = await freePort();
  busyPorts.add(port);
  const dir = await mkdtemp(join(tmpdir(), 'orbit-probe-'));
  const file = join(dir, 'xray.json');
  let exited: number | null = null;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await writeFile(file, JSON.stringify(xrayConfig(entry, port)), { mode: 0o600 });
    // .mjs/.ts: запуск тестовой подмены через node; в образе xray это бинарь
    const [cmd, args] = /\.(mjs|ts)$/.test(o.xray) ? [process.execPath, [o.xray, 'run', '-c', file]] : [o.xray, ['run', '-c', file]];
    child = spawn(cmd, args, { stdio: 'ignore' });
    child.once('exit', (c) => { exited = c ?? -1; });
    child.once('error', () => { exited = -1; });
    const deadline = Date.now() + 5000;
    for (;;) {
      if (exited !== null) return result('fail', `${label}: Xray не запустился (код ${exited})`);
      try { await tcpConnect('127.0.0.1', port, 300); break; } catch { /* ещё не слушает */ }
      if (Date.now() > deadline) return result('fail', `${label}: Xray не открыл порт за 5 с`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const t1 = Date.now();
    try {
      const res = await socksGet(port, o.ipHost, o.ipPort, '/ip', o.c2TimeoutMs);
      const ip = normalizeIp(res.body);
      if (res.status !== 200) return result('fail', `${label}: сервис IP ответил ${res.status}`);
      if (ip !== normalizeIp(expectedIp)) return result('fail', `${label}: выходной IP ${ip}, ожидался ${expectedIp}`);
      return result('ok', `${label}: выходной IP ${ip}`, Date.now() - t1);
    } catch (e) {
      if (errCode(e) === 'ETIMEDOUT') {
        const s = o.c2TimeoutMs / 1000;
        const hint = isPrivateIPv4(o.ipHost)
          ? ` Адрес точки ${o.ipHost} частный: freedom профиля ноды-выхода блокирует такие адреса. Добавьте в freedom профиля правило {"action":"allow","network":"tcp","ip":["${o.ipHost}/32"],"port":${o.ipPort}} (ключ finalRules).`
          : '';
        return result('fail', `${label}: тайм-аут ${s} с, ответ сервиса IP через каскад не получен.${hint}`);
      }
      return result('fail', `${label}: запрос к сервису IP через каскад не прошёл (${errCode(e)})`);
    }
  } finally {
    if (child) await stopChild(child, o.killGraceMs);
    busyPorts.delete(port);
    await rm(dir, { recursive: true, force: true });
  }
}

/** C2: подписка /json → конфиги с адресом ноды-входа → Xray → запрос к сервису IP точки через каскад. */
export async function checkC2(t: Target, o: ProbeOptions): Promise<CheckResult> {
  if (!o.ipHost || !o.ipPort) return result('skipped', 'у точки не задан адрес: сервис IP недоступен нодам-выходам');
  let url: URL;
  try {
    url = new URL(t.subscription_url!);
  } catch {
    return result('fail', 'URL подписки неверен');
  }
  if (!url.pathname.endsWith('/json')) url.pathname = `${url.pathname.replace(/\/$/, '')}/json`;
  let sub: unknown;
  try {
    // UA Xray-core: без него панель отдаёт не JSON-форму (стенд, X2)
    const res = await fetch(url, { headers: { 'user-agent': 'Xray-core' }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return result('fail', `подписка недоступна: HTTP ${res.status}`);
    sub = await res.json();
  } catch (e) {
    return result('fail', `подписка недоступна: ${errCode(e)}`);
  }
  // каждый конфиг запускает свой Xray: взломанная панель не должна исчерпать память сервера
  const all = selectEntries(sub, t.entry_address);
  const entries = all.slice(0, MAX_ENTRIES);
  const part = all.length > MAX_ENTRIES ? [`проверены ${MAX_ENTRIES} из ${all.length} конфигов подписки`] : [];
  if (!entries.length) return result('fail', `в подписке нет конфигов с адресом ноды-входа ${t.entry_address}`);
  const rs = await Promise.all(entries.map((e) => runEntry(e, t.expected_exit_ip!, o).catch((err) => result('fail', `${e.protocol}: внутренняя ошибка пробы (${errCode(err)})`))));
  const failed = rs.filter((r) => r.status === 'fail');
  const lat = rs.flatMap((r) => (r.latency_ms === null ? [] : [r.latency_ms]));
  const latency = lat.length ? Math.max(...lat) : null;
  if (failed.length) return result('fail', failed.map((r) => r.message).join('; '), latency);
  if (rs.every((r) => r.status === 'skipped')) return result('skipped', rs.map((r) => r.message).join('; '));
  return result('ok', [...part, ...rs.map((r) => r.message)].join('; '), latency);
}

// ---------------------------------------------------------------- сервис

export interface ProbeHandle {
  /** Один цикл проверок (для тестов и первого запуска); если цикл уже идёт, ждёт его, а не запускает второй. */
  runOnce(): Promise<void>;
  status(): StatusDoc;
  statusPort: number;
  ipPort: number | null;
  close(): Promise<void>;
}

const listen = (srv: Server, host: string, port: number) =>
  new Promise<void>((resolve, reject) => { srv.once('error', reject); srv.listen(port, host, () => { srv.off('error', reject); resolve(); }); });
const closeSrv = (srv: Server) => new Promise<void>((r) => srv.close(() => r()));

/** Окружение: PROBE_MODE (point|entry), PROBE_TARGETS, PROBE_SERVER (entry), PROBE_INTERVAL_S, PROBE_STATUS_HOST/PORT, PROBE_IP_HOST/PORT (point), PROBE_XRAY, PROBE_C1_TIMEOUT_MS, PROBE_C2_TIMEOUT_MS. */
export async function startProbe(env: Record<string, string | undefined>, log: (m: string) => void = (m) => console.log(m)): Promise<ProbeHandle> {
  const mode = env.PROBE_MODE === 'entry' ? 'entry' : 'point';
  let targets: Target[] = [];
  try {
    targets = parseTargets(env.PROBE_TARGETS, mode, log);
  } catch (e) {
    log((e as Error).message);
  }
  if (mode === 'entry') targets = targets.filter((t) => t.from === env.PROBE_SERVER);
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
  const opts: ProbeOptions = {
    xray: env.PROBE_XRAY || '/usr/local/bin/xray',
    c1TimeoutMs: num(env.PROBE_C1_TIMEOUT_MS, 3000),
    c2TimeoutMs: num(env.PROBE_C2_TIMEOUT_MS, 15_000),
    killGraceMs: num(env.PROBE_KILL_GRACE_MS, 3000),
    ipHost: normalizeIp(env.PROBE_IP_HOST ?? ''),
    ipPort: num(env.PROBE_IP_PORT, 0),
  };
  const intervalMs = Math.max(1, num(env.PROBE_INTERVAL_S, 60)) * 1000;

  const key = mode === 'entry' ? 'c1' : 'c2';
  const doc: StatusDoc = {};
  for (const t of targets) doc[t.link] = { [key]: result('skipped', t.skip ?? 'ожидание первого цикла') };

  // циклы не перекрываются: иначе два набора Xray на одних целях и гонка записи в doc
  let running: Promise<void> | null = null;
  const cycle = () => (running ??= runCycle().finally(() => { running = null; }));
  const runCycle = async () => {
    await Promise.all(targets.filter((t) => !t.skip).map(async (t) => {
      let r: CheckResult;
      try {
        r = mode === 'entry' ? await checkC1(t, opts) : await checkC2(t, opts);
      } catch (e) {
        r = result('fail', `внутренняя ошибка пробы (${errCode(e)})`);
      }
      doc[t.link] = { [key]: r };
      log(`${key} link=${t.link} status=${r.status}`);
    }));
  };

  const statusSrv = createHttp((req, res) => {
    if (req.method === 'GET' && req.url?.split('?')[0] === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(doc));
    } else res.writeHead(404).end();
  });
  const statusHost = env.PROBE_STATUS_HOST || '127.0.0.1';
  const statusPortWanted = num(env.PROBE_STATUS_PORT, 8082);
  try {
    await listen(statusSrv, statusHost, statusPortWanted);
  } catch (e) {
    // адрес сервера может быть внешним адресом за NAT (его нет на интерфейсе): доступ тогда ограничивает файрвол
    // адрес может быть именем (listen резолвит его: ENOTFOUND) или внешним адресом, которого нет на интерфейсе
    if (!['EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME'].includes(errCode(e)) || mode !== 'entry') {
      log(`статус: не удалось слушать ${statusHost}:${statusPortWanted} (${errCode(e)})`);
      throw e;
    }
    log(`адрес ${statusHost} не принадлежит интерфейсу или не резолвится (${errCode(e)}), статус слушается на 0.0.0.0`);
    await listen(statusSrv, '0.0.0.0', statusPortWanted);
  }

  let ipSrv: Server | null = null;
  const ipPortWanted = opts.ipPort;
  if (mode === 'point' && ipPortWanted) {
    // сервис IP: ответ — адрес клиента; его видит нода-выход каскада
    ipSrv = createHttp((req, res) => {
      if (req.url?.split('?')[0] === '/ip') res.writeHead(200, { 'content-type': 'text/plain' }).end(`${normalizeIp(req.socket.remoteAddress ?? '')}\n`);
      else res.writeHead(404).end();
    });
    await listen(ipSrv, isIP(opts.ipHost ?? '') === 6 ? '::' : '0.0.0.0', ipPortWanted);
  }

  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const loop = async () => {
    await cycle();
    if (!stopped) timer = setTimeout(() => void loop(), intervalMs);
  };
  const first = loop();

  return {
    runOnce: cycle,
    status: () => doc,
    statusPort: (statusSrv.address() as { port: number }).port,
    ipPort: ipSrv ? (ipSrv.address() as { port: number }).port : null,
    async close() {
      stopped = true;
      clearTimeout(timer);
      await first.catch(() => undefined);
      await Promise.all([closeSrv(statusSrv), ipSrv ? closeSrv(ipSrv) : undefined]);
    },
  };
}

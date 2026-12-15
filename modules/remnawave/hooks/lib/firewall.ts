// Правила файрвола по rawInbound Xray (docs/m4/research-xray-inbounds.md). rawInbound содержит секреты:
// отсюда наружу идут только порты и протоколы, сам объект не логируется и в сообщения не попадает.
import type { HookOutput } from './io.ts';

type Rule = NonNullable<HookOutput['firewall']>['rules'][number];
type Obj = Record<string, unknown>;

const obj = (x: unknown): Obj => (x && typeof x === 'object' ? (x as Obj) : {});
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** «443», «1000-1002», «80,443,2000-2010» → порты и диапазоны; null: не вычисляется (env:, мусор). */
function parsePorts(raw: unknown): Rule['port'][] | null {
  const items = typeof raw === 'number' ? [String(raw)] : typeof raw === 'string' ? raw.split(',').map((s) => s.trim()) : null;
  if (!items?.length) return null;
  const out: Rule['port'][] = [];
  for (const it of items) {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(it);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b > 65535 || a > b) return null;
    out.push(a === b ? a : [a, b]);
  }
  return out;
}

function protocols(raw: Obj): ('tcp' | 'udp')[] {
  const protocol = String(raw.protocol ?? '').toLowerCase();
  const stream = obj(raw.streamSettings);
  const net = String(stream.network ?? '').toLowerCase();
  const alpn = obj(stream.tlsSettings).alpn;
  if (protocol === 'wireguard' || protocol === 'hysteria' || ['kcp', 'mkcp', 'hysteria'].includes(net)) return ['udp'];
  if ((net === 'xhttp' || net === 'splithttp') && Array.isArray(alpn) && alpn.length === 1 && alpn[0] === 'h3') return ['udp'];
  if (protocol === 'shadowsocks' || protocol === 'tunnel' || protocol === 'dokodemo-door') {
    const n = obj(raw.settings).network;
    const list = typeof n === 'string' ? n.split(',').map((s) => s.trim().toLowerCase()).filter((s): s is 'tcp' | 'udp' => s === 'tcp' || s === 'udp') : [];
    return list.length ? [...new Set(list)] : ['tcp'];
  }
  return ['tcp'];
}

/** Правила одного inbound панели (`{tag, port, rawInbound}`); drift: порт вычислить не удалось. */
export function inboundRules(inbound: Obj): { rules: Rule[]; drift: string[] } {
  const raw = obj(inbound.rawInbound);
  const tag = String(inbound.tag ?? raw.tag ?? inbound.uuid ?? '?');
  const listen = typeof raw.listen === 'string' ? raw.listen : '';
  if (LOOPBACK.has(listen) || listen.startsWith('/') || listen.startsWith('@')) return { rules: [], drift: [] };
  const rawPort = raw.port ?? inbound.port;
  const ports = parsePorts(rawPort);
  if (!ports) {
    const env = typeof rawPort === 'string' && rawPort.startsWith('env:');
    return { rules: [], drift: [env ? `порт inbound ${tag} задан переменной окружения, правило не создано` : `порт inbound ${tag} не вычислен, правило не создано`] };
  }
  const protos = protocols(raw);
  return { rules: ports.flatMap((port) => protos.map((proto): Rule => ({ port, proto, from: 'any' }))), drift: [] };
}

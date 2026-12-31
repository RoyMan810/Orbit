// «Исправить»: только там, где решение однозначно, и только правка черновика. Действие выбирается по полю и правилу ответа проверки.
import { patchMonitoring, setSshAllow, type Issue, type Topology } from './lib.ts';
import { text } from './text.ts';

export interface Fix { label: string; warn?: string; apply: (t: Topology) => Topology }
export interface FixContext { myAddress: string | null; readAddress: Record<string, string> }

export const SSH_PATH = /^firewall\.per_server\.(.+)\.ssh\.allow_from$/;
export const ADDRESS_PATH = /^servers\[(\d+)\]\.address$/;

export function fixFor(i: Issue, t: Topology, ctx: FixContext): Fix | null {
  const ssh = SSH_PATH.exec(i.path)?.[1];
  // ошибка на том же поле означает «источники не заданы»: там выбор за человеком
  if (ssh && i.rule === 'R6' && i.severity === 'warning') {
    const me = ctx.myAddress;
    return me ? { label: text.fixes.onlyMine, warn: (me.includes(':') ? text.fixes.onlyMineWarn6 : text.fixes.onlyMineWarn)(me), apply: (x) => setSshAllow(x, ssh, [me]) } : null;
  }
  const n = ADDRESS_PATH.exec(i.path)?.[1];
  if (n !== undefined) {
    const s = t.servers[Number(n)];
    const read = s && !s.address ? ctx.readAddress[s.id] : undefined;
    return read ? { label: text.fixes.fill, warn: text.fixes.fillWarn(read), apply: (x) => ({ ...x, servers: x.servers.map((v) => (v.id === s!.id ? { ...v, address: read } : v)) }) } : null;
  }
  const point = /^monitoring\.points\[(\d+)\]$/.exec(i.path)?.[1];
  if (point !== undefined && i.rule === 'R6') {
    // замечание могло устареть: по номеру после правки лежит уже другая точка. server нет у точки на несуществующем сервере
    const id = t.monitoring?.points?.[Number(point)];
    const same = i.server ? id === i.server : id !== undefined && !t.servers.some((s) => s.id === id);
    if (!same) return null;
    return { label: text.fixes.dropPoint, apply: (x) => patchMonitoring(x, { points: (x.monitoring?.points ?? []).filter((_, k) => k !== Number(point)) }) };
  }
  return null;
}

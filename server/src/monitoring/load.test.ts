import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';
import { readHistory, readLoad } from './load.ts';

const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test' }), dataDir: ':memory:', consoleDir: process.cwd() };
const NOW = 1_800_000_000_000;
const thresholds = { cpu_warning: 80, cpu_critical: 90, mem_warning: 70, mem_critical: 85, disk_warning: 60, disk_critical: 75 };
const server = (name: string, state = 'Ok') => ({ id: `id-${name}`, name, info: { state, alerting_thresholds: thresholds } });
const stats = (over: object = {}) => ({
  cpu_perc: 12.5,
  mem_used_gb: 2,
  mem_total_gb: 8,
  disks: [{ mount: '/', used_gb: 10, total_gb: 100 }, { mount: '/data', used_gb: 45, total_gb: 50 }],
  refresh_ts: NOW - 45_000,
  ...over,
});

let api: Record<string, ReturnType<typeof vi.fn>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let cookie = '';
const get = (url: string) => app.inject({ url, headers: { cookie } });

beforeEach(async () => {
  api = {
    listServers: vi.fn().mockResolvedValue([server('edge')]),
    getSystemStats: vi.fn().mockResolvedValue(stats({ refresh_ts: Date.now() })),
    getHistoricalServerStats: vi.fn().mockResolvedValue({ stats: [] }),
    listOnboardingKeys: vi.fn().mockResolvedValue([]),
  };
  app = await buildApp(config, openDb(':memory:'), komodoStub() as never, () => api as never);
  cookie = await loginCookie(app);
});
afterEach(() => app.close());

describe('readLoad', () => {
  const read = () => readLoad(api as never, NOW);

  it('проценты, самый заполненный диск и действующие пороги', async () => {
    api.getSystemStats.mockResolvedValue(stats());
    expect(await read()).toEqual([{
      name: 'edge',
      state: 'fresh',
      at: new Date(NOW - 45_000).toISOString(),
      cpu: 12.5,
      mem: 25,
      disk: 90,
      disks: [{ mount: '/', percent: 10 }, { mount: '/data', percent: 90 }],
      limits: { cpu: { warning: 80, critical: 90 }, mem: { warning: 70, critical: 85 }, disk: { warning: 60, critical: 75 } },
    }]);
    expect(api.getSystemStats).toHaveBeenCalledWith('id-edge');
  });
  it('старше 45 секунд: stale; замер из будущего свежий', async () => {
    api.getSystemStats.mockResolvedValue(stats({ refresh_ts: NOW - 45_001 }));
    expect((await read())[0].state).toBe('stale');
    api.getSystemStats.mockResolvedValue(stats({ refresh_ts: NOW + 600_000 }));
    expect((await read())[0].state).toBe('fresh');
  });
  it('нулевой объём: null, а не 0 и не NaN', async () => {
    api.getSystemStats.mockResolvedValue(stats({ mem_total_gb: 0, disks: [{ mount: '/', used_gb: 0, total_gb: 0 }] }));
    expect((await read())[0]).toMatchObject({ mem: null, disk: null, disks: [] });
  });
  it('отказ одного и сервер не в сети: unknown, остальные на месте', async () => {
    api.listServers.mockResolvedValue([server('bad'), server('edge'), server('off', 'NotOk')]);
    api.getSystemStats.mockImplementation(async (id: string) => {
      if (id === 'id-bad') throw new Error('500');
      return stats();
    });
    const list = await read();
    expect(list.map((s) => [s.name, s.state, s.cpu])).toEqual([['bad', 'unknown', null], ['edge', 'fresh', 12.5], ['off', 'unknown', null]]);
    expect(list[0]).toMatchObject({ at: null, mem: null, disk: null, disks: [], limits: { cpu: { warning: 80, critical: 90 } } });
    expect(api.getSystemStats).not.toHaveBeenCalledWith('id-off'); // старый замер не выдаётся за текущий
  });
});

describe('readHistory', () => {
  it.each([
    ['hour', '30-sec', 30_000, 3_600_000],
    ['day', '10-min', 600_000, 86_400_000],
    ['fortnight', '2-hr', 7_200_000, 14 * 86_400_000],
  ] as const)('%s: шаг %s, старые первыми, старше периода отброшены', async (period, granularity, step, span) => {
    const point = (ts: number) => ({ ts, ...stats() });
    api.getHistoricalServerStats.mockResolvedValue({ stats: [point(NOW), point(NOW - span), point(NOW - span - 1)] });
    const res = await readHistory(api as never, 'id-edge', period, NOW);
    expect(res.step_ms).toBe(step);
    expect(res.points).toEqual([NOW - span, NOW].map((ts) => ({ at: new Date(ts).toISOString(), cpu: 12.5, mem: 25, disk: 90 })));
    expect(api.getHistoricalServerStats).toHaveBeenCalledWith('id-edge', granularity);
  });
});

describe('GET /api/monitoring/load', () => {
  it('список серверов', async () => {
    const res = await get('/api/monitoring/load');
    expect(res.json()).toMatchObject({ servers: [{ name: 'edge', state: 'fresh' }] });
  });
  it('отказ ListServers: 502 и в списке, и в истории', async () => {
    api.listServers.mockRejectedValue(new Error('timeout'));
    expect((await get('/api/monitoring/load')).statusCode).toBe(502);
    expect((await get('/api/monitoring/load/edge?period=hour')).statusCode).toBe(502);
  });
  it('история по имени; чужое имя 404, неизвестный период 400, отказ истории 502', async () => {
    expect((await get('/api/monitoring/load/edge?period=day')).json()).toEqual({ step_ms: 600_000, points: [] });
    expect((await get('/api/monitoring/load/other?period=day')).statusCode).toBe(404);
    expect((await get('/api/monitoring/load/edge?period=year')).statusCode).toBe(400);
    expect((await get('/api/monitoring/load/edge')).statusCode).toBe(400);
    api.getHistoricalServerStats.mockRejectedValue(new Error('timeout'));
    expect((await get('/api/monitoring/load/edge?period=day')).statusCode).toBe(502);
  });
  it('без сессии 401', async () => {
    expect((await app.inject('/api/monitoring/load')).statusCode).toBe(401);
  });
});

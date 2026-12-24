import { describe, expect, it, vi } from 'vitest';
import { KomodoClient, KomodoError, UpdateFailedError, isUnknownOutcome } from './client.ts';

const client = () => new KomodoClient({ baseUrl: 'https://k.test', auth: { type: 'jwt', jwt: 'x' } });

describe('waitUpdate', () => {
  it('опрашивает GetUpdate до Complete', async () => {
    const c = client();
    const get = vi.spyOn(c, 'getUpdate').mockResolvedValueOnce({ _id: { $oid: 'u' }, status: 'InProgress' }).mockResolvedValueOnce({ _id: { $oid: 'u' }, status: 'Complete', success: true });
    const u = await c.waitUpdate({ _id: { $oid: 'u' }, status: 'InProgress' }, { intervalMs: 1 });
    expect(u?.status).toBe('Complete');
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith('u');
  });
  it('success:false: ошибка с текстом последнего лога, это не «неизвестно»', async () => {
    const c = client();
    const e = await c
      .waitUpdate({ _id: { $oid: 'u' }, status: 'Complete', success: false, logs: [{ stage: 'Compose Up', stderr: 'port is already allocated' }] })
      .catch((x) => x);
    expect(e).toBeInstanceOf(UpdateFailedError);
    expect(e.message).toContain('port is already allocated');
    expect(isUnknownOutcome(e)).toBe(false);
  });
  it('обрыв скачивания образа: в тексте причина, а не прогресс', async () => {
    const stderr = ` Image a Pulling \n${' 5ece5b46f4f0 Downloading [==>  ]  8.389MB\n'.repeat(5000)} 5ece5b46f4f0 Pull complete \nfailed to copy: read: connection timed out`;
    const e = await client().waitUpdate({ _id: { $oid: 'u' }, status: 'Complete', success: false, logs: [{ stage: 'Compose Pull', stderr }] }).catch((x) => x);
    expect(e.message).toBe('Komodo: операция не удалась: Compose Pull Image a Pulling failed to copy: read: connection timed out');
  });
  it('K10: Core не дождался Periphery: исход неизвестен, HTML журнала Komodo убран из текста', async () => {
    const c = client();
    const stderr = '<span style="color: red">ERROR</span>: Timed out waiting for message.\n\n<span>TRACE</span>:\n\t<span>1</span>: deadline has elapsed';
    const e = await c.waitUpdate({ _id: { $oid: 'u' }, status: 'Complete', success: false, logs: [{ stage: 'Task Error', stderr }] }).catch((x) => x);
    expect(e).toBeInstanceOf(UpdateFailedError);
    expect(e.message).toBe('Komodo: операция не удалась: Task Error ERROR: Timed out waiting for message. TRACE: 1: deadline has elapsed');
    expect(isUnknownOutcome(e)).toBe(true);
  });
  it('InProgress без id: исход неизвестен, а не успех (так отвечает DeployStackIfChanged)', async () => {
    const e = await client().waitUpdate({ status: 'InProgress' }).catch((x) => x);
    expect(isUnknownOutcome(e)).toBe(true);
  });
  it('таймаут: исход неизвестен', async () => {
    const c = client();
    vi.spyOn(c, 'getUpdate').mockResolvedValue({ _id: { $oid: 'u' }, status: 'InProgress' });
    const e = await c.waitUpdate({ _id: { $oid: 'u' }, status: 'InProgress' }, { intervalMs: 1, timeoutMs: 20 }).catch((x) => x);
    expect(isUnknownOutcome(e)).toBe(true);
  });
  it('502/503/504 и сеть: неизвестно; 500 Komodo: отказ', () => {
    expect([504, 502, 500, 400].map((s) => isUnknownOutcome(new KomodoError('/write', s, '')))).toEqual([true, true, false, false]);
    expect(isUnknownOutcome(new TypeError('fetch failed'))).toBe(true);
  });
});

describe('waitUpdate: сбой чтения после принятой операции', () => {
  it('GetUpdate 500 или сеть: исход неизвестен, а не отказ', async () => {
    for (const err of [new KomodoError('/read', 500, 'jwt expired'), new TypeError('fetch failed')]) {
      const c = client();
      vi.spyOn(c, 'getUpdate').mockRejectedValue(err);
      const e = await c.waitUpdate({ _id: { $oid: 'u' }, status: 'InProgress' }, { intervalMs: 1 }).catch((x) => x);
      expect(isUnknownOutcome(e)).toBe(true);
    }
  });
});

const { mockUndiciFetch, MockProxyAgent, MockAgent } = vi.hoisted(() => ({
  mockUndiciFetch: vi.fn(),
  MockProxyAgent: vi.fn(),
  MockAgent: vi.fn(),
}));

vi.mock('undici', () => ({
  fetch: mockUndiciFetch,
  ProxyAgent: MockProxyAgent,
  Agent: MockAgent,
}));

vi.mock('node:dns', () => ({ lookup: vi.fn() }));

vi.mock('../db/database', () => ({
  db: {
    prepare: vi.fn().mockReturnValue({
      get: vi.fn(),
      run: vi.fn(),
    }),
  },
}));

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { db } from '../db/database';
import { parseUaClient, resolvePlayDuration, runEmbywatch, testEmbyConnection } from '../jobs/embywatch';

function mockSettings(settings: Record<string, string> = {}) {
  vi.mocked(db.prepare).mockReturnValue({
    get: vi.fn((key: string) => (key in settings ? { value: settings[key] } : undefined)),
    run: vi.fn(),
  } as any);
}

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(),
    text: vi.fn().mockResolvedValue(JSON.stringify(body)),
    body: { cancel: vi.fn().mockResolvedValue(undefined) },
  };
}

function streamRes(byteLen: number, totalSize = byteLen, status = 206) {
  let readOnce = false;
  return {
    ok: true,
    status,
    statusText: status === 206 ? 'Partial Content' : 'OK',
    headers: new Headers({
      'content-range': `bytes 0-${Math.max(0, byteLen - 1)}/${totalSize}`,
      'content-length': String(byteLen),
    }),
    body: {
      cancel: vi.fn().mockResolvedValue(undefined),
      getReader: () => ({
        read: vi.fn(async () => {
          if (readOnce) return { done: true, value: undefined };
          readOnce = true;
          return { done: false, value: new Uint8Array(byteLen) };
        }),
        cancel: vi.fn().mockResolvedValue(undefined),
      }),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSettings();
});

describe('resolvePlayDuration', () => {
  it('picks a random integer within [playDurationMin, playDurationMax] inclusive', () => {
    for (let i = 0; i < 30; i++) {
      const d = resolvePlayDuration({ playDurationMin: 60, playDurationMax: 120 });
      expect(d).toBeGreaterThanOrEqual(60);
      expect(d).toBeLessThanOrEqual(120);
      expect(Number.isInteger(d)).toBe(true);
    }
  });

  it('handles swapped min/max and single-sided min or max', () => {
    const swapped = resolvePlayDuration({ playDurationMin: 200, playDurationMax: 100 });
    expect(swapped).toBeGreaterThanOrEqual(100);
    expect(swapped).toBeLessThanOrEqual(200);
    expect(resolvePlayDuration({ playDurationMin: 90 })).toBe(90);
    expect(resolvePlayDuration({ playDurationMax: 150 })).toBe(150);
  });

  it('falls back to legacy playDuration or default when range is unset', () => {
    expect(resolvePlayDuration({ playDuration: 420 })).toBe(420);
    expect(resolvePlayDuration({}, 300)).toBe(300);
  });
});

describe('parseUaClient', () => {
  it('parses client names with spaces such as Hills Windows and simple names such as ai-player', () => {
    expect(parseUaClient('Hills Windows/1.7.3 (windows; 19041.vb_release.191206-1406)')).toEqual({
      client: 'Hills Windows',
      version: '1.7.3',
    });
    expect(parseUaClient('ai-player/0.2.2')).toEqual({
      client: 'ai-player',
      version: '0.2.2',
    });
    expect(parseUaClient('SenPlayer/6.1.2 CFNetwork/1490.0.4 Darwin/23.2.0')).toEqual({
      client: 'SenPlayer',
      version: '6.1.2',
    });
  });
});

describe('embywatch enhancements', () => {
  it('generates a neutral hex PlaySessionId, sends PlayMethod, and respects per-job deviceName', async () => {
    mockSettings({ default_device_name: 'GlobalDevice' });
    let playingBody: any;
    let authHeader = '';
    mockUndiciFetch.mockImplementation(async (url: string, init: any) => {
      if (url.includes('/Users/AuthenticateByName')) {
        authHeader = init?.headers?.['X-Emby-Authorization'] ?? '';
        return jsonRes({ AccessToken: 'tok', User: { Id: 'u1', Name: 'Alice' } });
      }
      if (url.includes('/Users/u1/Items?')) {
        return jsonRes({
          Items: [{ Id: 'm1', Name: 'Long Movie', Type: 'Movie', RunTimeTicks: 3600 * 10_000_000, MediaSources: [{ Id: 'ms1' }] }],
        });
      }
      if (url.includes('/Sessions/Playing/Stopped') || url.includes('/PlayedItems/')) {
        return jsonRes({});
      }
      if (url.includes('/Sessions/Playing')) {
        playingBody = JSON.parse(init.body);
        return jsonRes({});
      }
      return jsonRes({});
    });

    await runEmbywatch('https://emby.example.com', {
      username: 'alice',
      password: 'pw',
      playDurationMin: 1,
      playDurationMax: 1,
      deviceName: 'AppleTV-{username}',
      verifyPlayable: false,
    });

    expect(authHeader).toContain('Device="AppleTV-alice"');
    expect(playingBody.PlaySessionId).toMatch(/^[0-9a-f]{32}$/);
    expect(playingBody.PlaySessionId).not.toContain('bemby');
    expect(playingBody.PlayMethod).toBe('DirectPlay');
    expect(playingBody.IsMuted).toBe(false);
    expect(playingBody.VolumeLevel).toBe(100);
  });

  it('prefers an item long enough to cover the target watch duration over a short clip', async () => {
    let pickCount = 0;
    mockUndiciFetch.mockImplementation(async (url: string) => {
      if (url.includes('/Users/AuthenticateByName')) {
        return jsonRes({ AccessToken: 'tok', User: { Id: 'u1', Name: 'Alice' } });
      }
      if (url.includes('/Users/u1/Items?')) {
        pickCount++;
        if (pickCount === 1) {
          return jsonRes({
            Items: [{ Id: 'short1', Name: 'Short Clip', Type: 'Movie', RunTimeTicks: 1 * 10_000_000, MediaSources: [{ Id: 's1' }] }],
          });
        }
        return jsonRes({
          Items: [{ Id: 'long1', Name: 'Feature Film', Type: 'Movie', RunTimeTicks: 3600 * 10_000_000, MediaSources: [{ Id: 'l1' }] }],
        });
      }
      return jsonRes({});
    });

    const log = await runEmbywatch('https://emby.example.com', {
      username: 'alice',
      password: 'pw',
      playDuration: 1,
      verifyPlayable: false,
    });

    expect(pickCount).toBe(2);
    expect(log.title).toBe('Feature Film');
    expect(log.watchedSeconds).toBe(1);
  });

  it('caps Real Watch bytes when realWatchMaxMb is set', async () => {
    const capBytes = Math.floor(0.01 * 1_048_576); // ~10 KB
    let requestedRange = '';
    mockUndiciFetch.mockImplementation(async (url: string, init: any) => {
      if (url.includes('/Users/AuthenticateByName')) {
        return jsonRes({ AccessToken: 'tok', User: { Id: 'u1', Name: 'Alice' } });
      }
      if (url.includes('/Users/u1/Items?')) {
        return jsonRes({
          Items: [{ Id: 'm1', Name: 'Big 4K', Type: 'Movie', RunTimeTicks: 100 * 10_000_000, MediaSources: [{ Id: 'ms1', Size: 500_000_000 }] }],
        });
      }
      if (url.includes('/Videos/m1/stream')) {
        const range: string = init?.headers?.Range ?? '';
        if (range === 'bytes=0-0') return streamRes(1, 500_000_000);
        requestedRange = range;
        const m = /bytes=(\d+)-(\d+)/.exec(range);
        const len = m ? Number(m[2]) - Number(m[1]) + 1 : 4096;
        return streamRes(len, 500_000_000);
      }
      return jsonRes({});
    });

    const log = await runEmbywatch('https://emby.example.com', {
      username: 'alice',
      password: 'pw',
      playDuration: 1,
      verifyPlayable: false,
      realWatch: true,
      realWatchMaxMb: 0.01,
    });

    expect(requestedRange).toMatch(/^bytes=\d+-\d+$/);
    expect(log.streamedBytes).toBeLessThanOrEqual(capBytes);
    expect(log.streamedBytes).toBeGreaterThan(0);
  });

  it('uses in-library NextUp in Sequence Play before falling back to random', async () => {
    mockUndiciFetch.mockImplementation(async (url: string) => {
      if (url.includes('/Users/AuthenticateByName')) {
        return jsonRes({ AccessToken: 'tok', User: { Id: 'u1', Name: 'Alice' } });
      }
      if (url.includes('/Views')) {
        return jsonRes({ Items: [{ Id: 'lib-tv', Name: 'TV Shows' }] });
      }
      if (url.includes('/Items/Resume')) {
        return jsonRes({ Items: [] });
      }
      if (url.includes('/Shows/NextUp')) {
        return jsonRes({
          Items: [
            { Id: 'ep-other', Name: 'Other Lib Ep', Type: 'Episode', SeriesId: 's-other', RunTimeTicks: 100 * 10_000_000, MediaSources: [{ Id: 'o' }] },
            { Id: 'ep-next', Name: 'InLib NextUp Ep', Type: 'Episode', SeriesId: 's-tv', RunTimeTicks: 100 * 10_000_000, MediaSources: [{ Id: 'n' }] },
          ],
        });
      }
      if (url.includes('/Items/ep-other/Ancestors')) return jsonRes([{ Id: 'lib-movies' }]);
      if (url.includes('/Items/ep-next/Ancestors')) return jsonRes([{ Id: 'lib-tv' }]);
      if (url.includes('/Users/u1/Items/s-other')) return jsonRes({ ParentId: 'lib-movies' });
      return jsonRes({});
    });

    const log = await runEmbywatch('https://emby.example.com', {
      username: 'alice',
      password: 'pw',
      playDuration: 1,
      verifyPlayable: false,
      sequencePlay: true,
      library: 'TV Shows',
    });

    expect(log.title).toBe('InLib NextUp Ep');
    expect(log.startSeconds).toBe(0);
  });

  it('returns libraries from testEmbyConnection and uses unified default device name', async () => {
    let authHeader = '';
    mockUndiciFetch.mockImplementation(async (url: string, init: any) => {
      if (url.includes('/Users/AuthenticateByName')) {
        authHeader = init?.headers?.['X-Emby-Authorization'] ?? '';
        return jsonRes({ AccessToken: 'tok', User: { Id: 'u1', Name: 'Alice' } });
      }
      if (url.includes('/Users/u1/Views')) {
        return jsonRes({ Items: [{ Id: 'v1', Name: 'Movies' }, { Id: 'v2', Name: 'Anime' }] });
      }
      return jsonRes({});
    });

    const res = await testEmbyConnection('https://emby.example.com', {
      username: 'alice',
      password: 'pw',
    });

    expect(res.ok).toBe(true);
    expect(res.userName).toBe('Alice');
    expect(res.libraries).toEqual([
      { id: 'v1', name: 'Movies' },
      { id: 'v2', name: 'Anime' },
    ]);
    expect(authHeader).toContain('Device="Yamby"');
  });

  it('retries and tolerates a timed-out final Stopped report after playback completes', async () => {
    let stopCalls = 0;
    mockUndiciFetch.mockImplementation(async (url: string) => {
      if (url.includes('/Users/AuthenticateByName')) {
        return jsonRes({ AccessToken: 'tok', User: { Id: 'u1', Name: 'Alice' } });
      }
      if (url.includes('/Users/u1/Items?')) {
        return jsonRes({
          Items: [{ Id: 'm1', Name: 'Long Movie', Type: 'Movie', RunTimeTicks: 3600 * 10_000_000, MediaSources: [{ Id: 'ms1' }] }],
        });
      }
      if (url.includes('/Sessions/Playing/Stopped')) {
        stopCalls++;
        throw new Error('The operation was aborted due to timeout');
      }
      return jsonRes({});
    });

    const log = await runEmbywatch('https://emby.example.com', {
      username: 'alice',
      password: 'pw',
      playDuration: 1,
      verifyPlayable: false,
    });

    expect(stopCalls).toBe(2);
    expect(log.watchedSeconds).toBe(1);
    expect(log.markedWatched).toBe(true);
  });
});

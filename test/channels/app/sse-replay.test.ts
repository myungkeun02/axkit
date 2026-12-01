import { describe, expect, it } from 'vitest';
import type { AppEvent } from '../../../src/channels/app/protocol.js';
import type { AppConfirmer } from '../../../src/channels/app/confirm.js';
import type { AppEventLog } from '../../../src/channels/app/log.js';
import { appTexts } from '../../../src/channels/app/locale.js';
import type { Presence } from '../../../src/channels/app/presence.js';
import { registerAppRoutes } from '../../../src/channels/app/routes.js';
import { decodeUploadHeader } from '../../../src/mobile/app-api.js';
import type { DeviceApi, DeviceCaller, DeviceEventStream } from '../../../src/core/contracts/device-api.js';
import { createTestContext } from '../../support/context.js';
import { flush } from '../../core/helpers.js';

function makeEvent(seq: number, text: string): AppEvent {
  return { seq, at: '2026-11-18T00:00:00.000Z', type: 'message', role: 'assistant', text };
}

function setupStreamHarness(opts: {
  afterImpl: (after: number, limit: number) => Promise<AppEvent[]>;
  lastSeq?: number;
}) {
  const { ctx } = createTestContext();
  let streamOpen: ((caller: DeviceCaller, stream: DeviceEventStream, lastEventId?: string) => void) | undefined;
  const api: DeviceApi = {
    route: () => undefined,
    upload: () => undefined,
    download: () => undefined,
    deviceActive: async () => true,
    stream: (_path, open) => {
      streamOpen = open;
    },
  };
  const listeners = new Set<(event: AppEvent) => void>();
  const log = {
    lastSeq: async () => opts.lastSeq ?? 10,
    oldestSeq: async () => 1,
    after: opts.afterImpl,
    subscribe: (listener: (event: AppEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as AppEventLog;
  const presence = {
    touch: async () => undefined,
    streamOpened: async () => undefined,
    streamClosed: async () => undefined,
  } as unknown as Presence;
  registerAppRoutes(api, {
    ctx,
    log,
    confirmer: {} as AppConfirmer,
    presence,
    texts: appTexts('ko'),
  });
  const sent: { event: string; id?: string; data: unknown }[] = [];
  let closed = false;
  const closeListeners: (() => void)[] = [];
  const stream: DeviceEventStream = {
    send: (event, data, id) => {
      sent.push({ event, data, ...(id !== undefined ? { id } : {}) });
    },
    onClose: (listener) => {
      if (closed) listener();
      else closeListeners.push(listener);
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners.splice(0)) listener();
    },
  };
  const caller: DeviceCaller = { deviceId: 'dev-1', deviceName: 'phone', platform: 'ios' };
  return {
    open: (lastEventId?: string) => streamOpen?.(caller, stream, lastEventId),
    emit: (event: AppEvent) => {
      for (const listener of listeners) listener(event);
    },
    sent,
    close: () => stream.close(),
    isClosed: () => closed,
  };
}

describe('SSE stream replay safety', () => {
  it('never duplicates or drops live events arriving while log.after() is in flight', async () => {
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    let call = 0;
    const h = setupStreamHarness({
      lastSeq: 2,
      afterImpl: async (after) => {
        call += 1;
        if (call === 1) return [makeEvent(1, 'one'), makeEvent(2, 'two')].filter((e) => e.seq > after);
        await tailGate;
        // Simulate tail read returning seq 3 which was ALSO emitted live while tail was in flight
        return [makeEvent(3, 'three')].filter((e) => e.seq > after);
      },
    });

    h.open('0');
    await flush();
    // Live events 3 (already in tail) and 4 (arrived after tail snapshot) arrive while replaying is still true
    h.emit(makeEvent(3, 'three'));
    h.emit(makeEvent(4, 'four'));
    releaseTail();
    await flush();
    await flush();
    // Live event 5 arrives after replay finishes; stale duplicate 3 is ignored
    h.emit(makeEvent(3, 'stale'));
    h.emit(makeEvent(5, 'five'));

    expect(h.sent.map((entry) => entry.id)).toEqual(['1', '2', '3', '4', '5']);
    h.close();
  });

  it('stops sending if the stream closes mid-replay', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = setupStreamHarness({
      lastSeq: 2,
      afterImpl: async () => {
        await gate;
        return [makeEvent(1, 'one'), makeEvent(2, 'two')];
      },
    });

    h.open('0');
    await flush();
    h.close();
    release();
    await flush();
    await flush();

    expect(h.sent).toEqual([]);
  });

  it('catches replay failures cleanly and closes the stream without unhandled rejections', async () => {
    const h = setupStreamHarness({
      lastSeq: 2,
      afterImpl: async () => {
        throw new Error('sqlite busy');
      },
    });

    h.open('0');
    await flush();
    await flush();

    expect(h.isClosed()).toBe(true);
    expect(h.sent).toEqual([]);
  });
});

describe('decodeUploadHeader', () => {
  it('decodes percent-encoded UTF-8 values and falls back on malformed percent sequences', () => {
    expect(decodeUploadHeader('meet%2Dhanbit')).toBe('meet-hanbit');
    expect(decodeUploadHeader(encodeURIComponent('meet-한빛'))).toBe('meet-한빛');
    expect(decodeUploadHeader('%E0%A4%A')).toBe('%E0%A4%A');
  });
});

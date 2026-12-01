import { describe, expect, it } from 'vitest';
import type { BotGroup, BotInput, BotTeam } from '../../../src/core/contracts/bots.js';
import { Contracts } from '../../../src/core/contracts/index.js';
import { Caps } from '../../../src/core/plugin/types.js';
import type { ChannelHub } from '../../../src/core/hub/hub.js';
import { pushPlan } from '../../../src/channels/app/push.js';
import { appTexts } from '../../../src/channels/app/locale.js';
import { ReadWatermarks } from '../../../src/channels/app/read-state.js';
import type { ChannelEntry } from '../../../src/channels/app/views/channels.js';
import type { KeyValueStore } from '../../../src/core/store/types.js';
import { api, events, pairApp, startApp } from './harness.js';

interface ChannelsPayload {
  updatedAt: string;
  channels: ChannelEntry[];
}

function memoryKv(): KeyValueStore {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

describe('views/channels & POST read (read-sync)', () => {
  it('advertises channels and read-sync capabilities and serves the main room by default', async () => {
    const h = await startApp();
    try {
      const { token } = await pairApp(h);
      const caps = (await (await api(h, token, 'capabilities')).json()) as {
        features: string[];
        views: { name: string; version: number; actions: string[] }[];
      };
      expect(caps.features).toEqual(expect.arrayContaining(['channels', 'read-sync']));
      expect(caps.views).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'channels', version: 1, actions: [] })]));

      const res = await api(h, token, 'views/channels');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; view: string; version: number; data: ChannelsPayload };
      expect(body.ok).toBe(true);
      expect(body.view).toBe('channels');
      expect(Date.parse(body.data.updatedAt)).not.toBeNaN();
      expect(body.data.channels).toEqual([
        {
          id: '',
          label: '비서',
          kind: 'conversation',
          writable: true,
          group: '개인',
          lastSeq: 0,
          count: 0,
          readSeq: 0,
          unread: 0,
        },
      ]);
    } finally {
      await h.stop();
    }
  });

  it('lists bot rooms, team rooms and group meeting rooms with previews, unread counts and monotonic read-sync', async () => {
    const groups: BotGroup[] = [
      { id: 'alpha', label: '알파' },
      { id: 'beta', label: '베타' },
    ];
    const teams: BotTeam[] = [
      {
        id: 'team-dev',
        group: 'alpha',
        name: '개발팀',
        kind: 'dev',
        tiers: { lead: 'S', staff: 'A', reviewer: 'S' },
        lead: 'dev-lead',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'team-ops',
        group: 'alpha',
        name: '운영팀',
        kind: 'general',
        tiers: { lead: 'S', staff: 'A' },
        lead: 'ops-lead',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const bots: BotInput[] = [
      { id: 'dev-lead', name: '준호', role: '개발 팀장', group: 'alpha', team: 'team-dev', rank: 'lead', kind: 'dev', origin: 'owner' },
      { id: 'dev-staff', name: '지민', role: '개발자', group: 'alpha', team: 'team-dev', rank: 'staff', kind: 'dev', origin: 'owner' },
      { id: 'ops-lead', name: '수진', role: '운영 팀장', group: 'alpha', team: 'team-ops', rank: 'lead', kind: 'general', origin: 'owner' },
      { id: 'solo-bot', name: '리서처', role: '자료 조사', group: 'beta', kind: 'general', origin: 'owner' },
      { id: 'loose-bot', name: '메모봇', role: '메모 정리', kind: 'general', origin: 'owner' },
    ];

    const h = await startApp();
    try {
      const directory = h.app.host.capability(Contracts.bots)!;
      for (const group of groups) await directory.upsertGroup(group);
      for (const team of teams) await directory.upsertTeam(team);
      for (const bot of bots) await directory.upsert(bot);

      const { token } = await pairApp(h);
      const hub = h.app.host.capability(Caps.channels) as ChannelHub;
      expect(hub).toBeDefined();

      // Assistant reply + notice + card in main chat
      const longText = `${'가'.repeat(90)} 끝`;
      await hub.reply({ channelId: 'channel.app', address: 'owner' }, { text: '안녕하세요' });
      await hub.send({ text: longText });
      const pendingCard = hub.confirm({
        summary: '배포 승인 요청',
        effects: ['send'],
        toolName: 'test.deploy',
      });

      // Bot messages in team-dev and team-ops (team-ops newer than team-dev)
      await h.app.bus.emit('bots.message', { bot: { id: 'dev-lead', name: '준호' }, text: 'PR 열었어요', channel: 'team-dev' });
      await h.app.bus.emit('bots.message', { bot: { id: 'ops-lead', name: '수진' }, text: '일정 정리 끝', channel: 'team-ops' });
      await h.app.bus.emit('bots.message', { bot: { id: 'ops-lead', name: '수진' }, text: '체크리스트도 올렸어요', channel: 'team-ops' });

      const readChannels = async (): Promise<ChannelsPayload> => {
        const res = await api(h, token, 'views/channels');
        expect(res.status).toBe(200);
        return ((await res.json()) as { data: ChannelsPayload }).data;
      };

      const initial = await readChannels();
      // Main room first, then alpha meeting room, then team-ops before team-dev (more recent), then beta solo-bot, then loose-bot
      expect(initial.channels.map((c) => c.id)).toEqual(['', 'meet-alpha', 'team-ops', 'team-dev', 'solo-bot', 'loose-bot']);

      const main = initial.channels[0]!;
      expect(main).toMatchObject({
        id: '',
        label: '비서',
        kind: 'conversation',
        writable: true,
        group: '개인',
        count: 3,
        lastSeq: 3,
        readSeq: 0,
        unread: 3,
        preview: '배포 승인 요청',
        lastAuthor: '비서',
      });
      expect(main.lastAt).toBeDefined();

      const teamOps = initial.channels.find((c) => c.id === 'team-ops')!;
      expect(teamOps).toMatchObject({
        id: 'team-ops',
        label: '운영팀',
        kind: 'team',
        writable: true,
        group: '알파',
        lead: { id: 'ops-lead', name: '수진' },
        count: 2,
        lastSeq: 6,
        readSeq: 0,
        unread: 2,
        preview: '체크리스트도 올렸어요',
        lastAuthor: '수진',
      });

      const teamDev = initial.channels.find((c) => c.id === 'team-dev')!;
      expect(teamDev).toMatchObject({
        id: 'team-dev',
        lead: { id: 'dev-lead', name: '준호' },
        count: 1,
        lastSeq: 4,
        unread: 1,
        preview: 'PR 열었어요',
        lastAuthor: '준호',
      });

      // Verify >80 char preview truncation on a room with long text
      await h.app.bus.emit('bots.message', { bot: { id: 'solo-bot', name: '리서처' }, text: longText, channel: 'solo-bot' });
      const afterLong = await readChannels();
      const solo = afterLong.channels.find((c) => c.id === 'solo-bot')!;
      expect([...(solo.preview ?? '')].length).toBe(80);
      expect(solo.preview?.endsWith('…')).toBe(true);

      // POST read on team-ops upTo 5 (partial read: 1 message still unread)
      const partial = await api(h, token, 'read', { channel: 'team-ops', upTo: 5 });
      expect(partial.status).toBe(200);
      expect(await partial.json()).toEqual({ ok: true, changed: true });

      const afterPartial = await readChannels();
      const opsAfterPartial = afterPartial.channels.find((c) => c.id === 'team-ops')!;
      expect(opsAfterPartial.readSeq).toBe(5);
      expect(opsAfterPartial.unread).toBe(1);
      // read event must NOT inflate count or lastSeq
      expect(opsAfterPartial.count).toBe(2);
      expect(opsAfterPartial.lastSeq).toBe(6);

      // POST read again with same/older upTo → changed: false and no duplicate read event
      const stale = await api(h, token, 'read', { channel: 'team-ops', upTo: 4 });
      expect(stale.status).toBe(200);
      expect(await stale.json()).toEqual({ ok: true, changed: false });

      const same = await api(h, token, 'read', { channel: 'team-ops', upTo: 5 });
      expect(same.status).toBe(200);
      expect(await same.json()).toEqual({ ok: true, changed: false });

      // POST read on main room with channel: ""
      const readMain = await api(h, token, 'read', { channel: '', upTo: 3 });
      expect(readMain.status).toBe(200);
      expect(await readMain.json()).toEqual({ ok: true, changed: true });

      const afterMainRead = await readChannels();
      expect(afterMainRead.channels[0]).toMatchObject({ readSeq: 3, unread: 0, lastSeq: 3, count: 3 });

      // Check emitted 'read' events in log
      const allEvents = await events(h, token);
      const readEvents = allEvents.filter((event) => event.type === 'read');
      expect(readEvents).toHaveLength(2);
      expect(readEvents[0]).toMatchObject({ type: 'read', channel: 'team-ops', upTo: 5 });
      expect(readEvents[1]).toMatchObject({ type: 'read', upTo: 3 });
      expect('channel' in readEvents[1]!).toBe(false);

      // Invalid POST read requests
      expect((await api(h, token, 'read', { channel: 'no-such-room', upTo: 1 })).status).toBe(400);
      expect((await api(h, token, 'read', { channel: '', upTo: -1 })).status).toBe(400);
      expect((await api(h, token, 'read', {})).status).toBe(400);

      // Close pending card so harness shuts down cleanly
      const cardEvent = allEvents.find((event) => event.type === 'card');
      expect(cardEvent).toBeDefined();
      await api(h, token, `cards/${cardEvent!.cardId}`, { decision: 'approve' });
      await pendingCard;
    } finally {
      await h.stop();
    }
  });

  it('advances the channel read watermark when the owner sends a message', async () => {
    const h = await startApp();
    try {
      const directory = h.app.host.capability(Contracts.bots)!;
      await directory.upsertGroup({ id: 'g1', label: '회사' });
      await directory.upsert({ id: 'helper', name: '도우미', role: '보조', group: 'g1', kind: 'general', origin: 'owner' });

      const { token } = await pairApp(h);
      const hub = h.app.host.capability(Caps.channels) as ChannelHub;

      await hub.reply({ channelId: 'channel.app', address: 'owner' }, { text: '보고서 준비됐어요' });
      await h.app.bus.emit('bots.message', { bot: { id: 'helper', name: '도우미' }, text: '초안 올렸어요', channel: 'helper' });

      const before = ((await (await api(h, token, 'views/channels')).json()) as { data: ChannelsPayload }).data;
      expect(before.channels.find((c) => c.id === '')).toMatchObject({ readSeq: 0, unread: 1 });
      expect(before.channels.find((c) => c.id === 'helper')).toMatchObject({ readSeq: 0, unread: 1 });

      // Owner replies in main chat
      const mainSend = (await (await api(h, token, 'messages', { text: '좋아요' })).json()) as { ok: boolean; seq: number };
      expect(mainSend.ok).toBe(true);

      // Owner replies in bot room
      const botSend = (await (await api(h, token, 'messages', { text: '확인했어요', channel: 'helper' })).json()) as { ok: boolean; seq: number };
      expect(botSend.ok).toBe(true);

      const after = ((await (await api(h, token, 'views/channels')).json()) as { data: ChannelsPayload }).data;
      expect(after.channels.find((c) => c.id === '')).toMatchObject({
        lastSeq: mainSend.seq,
        readSeq: mainSend.seq,
        unread: 0,
        preview: '좋아요',
        lastAuthor: 'owner',
      });
      expect(after.channels.find((c) => c.id === 'helper')).toMatchObject({
        lastSeq: botSend.seq,
        readSeq: botSend.seq,
        unread: 0,
        preview: '확인했어요',
        lastAuthor: 'owner',
      });
    } finally {
      await h.stop();
    }
  });

  it('persists read watermarks monotonically in kv across instances', async () => {
    const kv = memoryKv();
    const first = new ReadWatermarks(kv);
    expect(await first.advance('', 10)).toEqual({ changed: true, seq: 10 });
    expect(await first.advance('', 7)).toEqual({ changed: false, seq: 10 });
    expect(await first.advance('team-ops', 22)).toEqual({ changed: true, seq: 22 });

    const reloaded = new ReadWatermarks(kv);
    expect(await reloaded.get('')).toBe(10);
    expect(await reloaded.get('team-ops')).toBe(22);
    expect(await reloaded.all()).toEqual({ '': 10, 'team-ops': 22 });
  });

  it('never generates an APNs push for read events', () => {
    const plan = pushPlan(
      { type: 'read', seq: 10, at: '2026-12-01T00:00:00.000Z', channel: 'team-dev', upTo: 9 },
      { assistantName: '비서', texts: appTexts('ko'), hideContent: false, badge: 1 },
    );
    expect(plan).toBeUndefined();
  });
});

import { Contracts } from '../../../core/contracts/index.js';
import { meetingChannel } from '../../../core/contracts/bots.js';
import type { AppView } from '../../../core/contracts/device-api.js';
import type { PluginContext } from '../../../core/plugin/types.js';
import type { AppEventLog } from '../log.js';
import type { AppEvent } from '../protocol.js';
import type { ReadWatermarks } from '../read-state.js';

export interface ChannelsViewOptions {
  ctx: PluginContext;
  log: AppEventLog;
  readState: ReadWatermarks;
}

export interface ChannelEntry {
  id: string;
  label: string;
  kind: 'conversation' | 'channel' | 'team';
  writable: boolean;
  group: string;
  lead?: { id: string; name: string };
  lastSeq: number;
  count: number;
  lastAt?: string;
  preview?: string;
  lastAuthor?: string;
  readSeq: number;
  unread: number;
}

interface ChannelStats {
  lastSeq: number;
  count: number;
  lastAt?: string;
  preview?: string;
  lastAuthor?: string;
  unread: number;
}

const PREVIEW_MAX = 80;

function previewText(raw: string): string {
  const clean = raw.trim().replace(/\s+/g, ' ');
  const chars = [...clean];
  return chars.length > PREVIEW_MAX ? `${chars.slice(0, PREVIEW_MAX - 1).join('')}…` : clean;
}

function summarize(
  events: readonly AppEvent[],
  watermarks: Readonly<Record<string, number>>,
  assistantName: string,
): Map<string, ChannelStats> {
  const byChannel = new Map<string, ChannelStats>();
  const touch = (id: string): ChannelStats => {
    let entry = byChannel.get(id);
    if (entry === undefined) {
      entry = { lastSeq: 0, count: 0, unread: 0 };
      byChannel.set(id, entry);
    }
    return entry;
  };
  for (const event of events) {
    if (event.type === 'card_closed' || event.type === 'read') continue;
    let channel = '';
    let text = '';
    let author = assistantName;
    let countsAsUnread = false;
    if (event.type === 'message') {
      channel = event.channel ?? '';
      text = event.text;
      author = event.author?.name ?? (event.role === 'owner' ? 'owner' : assistantName);
      countsAsUnread = event.role !== 'owner';
    } else if (event.type === 'notice') {
      text = event.text;
      countsAsUnread = true;
    } else if (event.type === 'card') {
      text = event.summary;
      countsAsUnread = true;
    } else if (event.type === 'delegation') {
      text = event.summary ?? event.task;
      author = event.bot.name;
    }
    const stat = touch(channel);
    stat.count += 1;
    stat.lastSeq = event.seq;
    stat.lastAt = event.at;
    const preview = previewText(text);
    if (preview !== '') stat.preview = preview;
    stat.lastAuthor = author;
    if (countsAsUnread && event.seq > (watermarks[channel] ?? 0)) stat.unread += 1;
  }
  return byChannel;
}

function sortByRecent(rooms: ChannelEntry[]): ChannelEntry[] {
  return rooms
    .map((room, index) => ({ room, index }))
    .sort((a, b) => (b.room.lastSeq !== a.room.lastSeq ? b.room.lastSeq - a.room.lastSeq : a.index - b.index))
    .map((item) => item.room);
}

/**
 * View "channels" (§7.2, §21.2): every chat room — main assistant conversation, team rooms, bot rooms and group lead
 * meeting rooms — with last-message preview, cross-device `readSeq`, and server-computed `unread` counts.
 */
export function channelsView({ ctx, log, readState }: ChannelsViewOptions): AppView {
  const korean = ctx.assistant.language !== 'en';
  return {
    name: 'channels',
    version: 1,
    async read() {
      const [events, watermarks] = await Promise.all([log.all(), readState.all()]);
      const stats = summarize(events, watermarks, ctx.assistant.name);
      const entry = (base: Pick<ChannelEntry, 'id' | 'label' | 'kind' | 'writable' | 'group' | 'lead'>): ChannelEntry => {
        const stat = stats.get(base.id);
        return {
          id: base.id,
          label: base.label,
          kind: base.kind,
          writable: base.writable,
          group: base.group,
          ...(base.lead !== undefined ? { lead: base.lead } : {}),
          lastSeq: stat?.lastSeq ?? 0,
          count: stat?.count ?? 0,
          ...(stat?.lastAt !== undefined ? { lastAt: stat.lastAt } : {}),
          ...(stat?.preview !== undefined ? { preview: stat.preview } : {}),
          ...(stat?.lastAuthor !== undefined ? { lastAuthor: stat.lastAuthor } : {}),
          readSeq: watermarks[base.id] ?? 0,
          unread: stat?.unread ?? 0,
        };
      };

      const channels: ChannelEntry[] = [
        entry({
          id: '',
          label: ctx.assistant.name,
          kind: 'conversation',
          writable: true,
          group: korean ? '개인' : 'Personal',
        }),
      ];

      const directory = ctx.tryUse(Contracts.bots);
      if (directory !== undefined) {
        const [bots, groups, teams] = await Promise.all([directory.list(), directory.groups(), directory.teams()]);
        const botsById = new Map(bots.map((bot) => [bot.id, bot]));
        const teamIds = new Set(teams.map((team) => team.id));
        const knownGroups = new Set(groups.map((group) => group.id));
        const seen = new Set<string>(['']);

        for (const group of groups) {
          const groupTeams = teams.filter((team) => team.group === group.id);
          const groupBots = bots.filter((bot) => bot.group === group.id);
          if (groupTeams.length === 0 && groupBots.length === 0) continue;
          if (groupTeams.length > 0) {
            const meetId = meetingChannel(group.id);
            if (!seen.has(meetId)) {
              seen.add(meetId);
              channels.push(
                entry({
                  id: meetId,
                  label: korean ? '팀장회의' : 'Lead meeting',
                  kind: 'channel',
                  writable: true,
                  group: group.label,
                }),
              );
            }
            const groupRooms: ChannelEntry[] = [];
            for (const team of groupTeams) {
              if (seen.has(team.id)) continue;
              seen.add(team.id);
              const leadBot = botsById.get(team.lead);
              groupRooms.push(
                entry({
                  id: team.id,
                  label: team.name,
                  kind: 'team',
                  writable: true,
                  group: group.label,
                  lead: { id: team.lead, name: leadBot?.name ?? team.name },
                }),
              );
            }
            for (const bot of groupBots) {
              if ((bot.team !== undefined && teamIds.has(bot.team)) || seen.has(bot.id)) continue;
              seen.add(bot.id);
              groupRooms.push(
                entry({
                  id: bot.id,
                  label: bot.name,
                  kind: 'team',
                  writable: true,
                  group: group.label,
                  lead: { id: bot.id, name: bot.name },
                }),
              );
            }
            channels.push(...sortByRecent(groupRooms));
          } else {
            const botRooms: ChannelEntry[] = [];
            for (const bot of groupBots) {
              if (seen.has(bot.id)) continue;
              seen.add(bot.id);
              botRooms.push(
                entry({
                  id: bot.id,
                  label: bot.name,
                  kind: 'team',
                  writable: true,
                  group: group.label,
                  lead: { id: bot.id, name: bot.name },
                }),
              );
            }
            channels.push(...sortByRecent(botRooms));
          }
        }

        const loose: ChannelEntry[] = [];
        for (const bot of bots) {
          if (bot.group !== undefined && knownGroups.has(bot.group)) continue;
          if (bot.team !== undefined && teamIds.has(bot.team)) continue;
          if (seen.has(bot.id)) continue;
          seen.add(bot.id);
          loose.push(
            entry({
              id: bot.id,
              label: bot.name,
              kind: 'team',
              writable: true,
              group: korean ? '기타' : 'Other',
              lead: { id: bot.id, name: bot.name },
            }),
          );
        }
        channels.push(...sortByRecent(loose));
      }

      return { updatedAt: ctx.clock.now().toISOString(), channels };
    },
  };
}

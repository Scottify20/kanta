import type { Lyric } from '@braccato/parsers';

import type { PartySessionService, UserProfile } from '../../../shared/services/party-session.service';
import type { SongManifest } from '../../../shared/services/songs.service';
import type { QueueItem } from '../../queue/interfaces/queue.models';

/** Default Song Announcement hold duration (kept exported for view/test consumers). */
export const ANNOUNCEMENT_HOLD_MS = 5000;

export interface PrePlayClock {
  startPerfMs: number;
  delayMs: number;
  baseLyricSec: number;
  tempo: number;
  pausedAtPerfMs?: number | null;
}

export interface AnnouncementSinger {
  id: string;
  name: string;
  initials: string;
  accentColor: string;
  avatar: string | null;
}

export interface SongAnnouncement {
  id: number;
  title: string;
  artist: string;
  album: string;
  coverUrl: string | null;
  previewCoverUrl: string | null;
  singers: AnnouncementSinger[];
  isDuet: boolean;
  originRect: DOMRect | null;
  durationMs: number;
  exiting: boolean;
}

export function firstVocalStartSeconds(lyrics: Lyric[] | null, offsetMs: number): number | null {
  if (!lyrics?.length) return null;
  for (const line of lyrics) {
    const rec = line as unknown as {
      startTimeMs?: number;
      startTime?: number;
      words?: string;
      isInstrumental?: boolean;
      parts?: Array<{ startTimeMs?: number; words?: string }>;
    };
    if (rec.isInstrumental) continue;
    const hasText =
      (typeof rec.words === 'string' && rec.words.trim().length > 0) ||
      (rec.parts?.some((p) => typeof p.words === 'string' && p.words.trim().length > 0) ?? false);
    if (!hasText) continue;

    let rawSec: number | null = null;
    if (typeof rec.startTimeMs === 'number' && Number.isFinite(rec.startTimeMs)) {
      rawSec = rec.startTimeMs / 1000;
    } else if (
      typeof rec.parts?.[0]?.startTimeMs === 'number' &&
      Number.isFinite(rec.parts[0].startTimeMs)
    ) {
      rawSec = rec.parts[0].startTimeMs / 1000;
    } else if (typeof rec.startTime === 'number' && Number.isFinite(rec.startTime)) {
      rawSec = rec.startTime;
    }

    if (rawSec !== null) {
      return Math.max(0, rawSec + offsetMs / 1000);
    }
  }
  return null;
}

export function formatPlaybackTime(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(clamped / 60)
    .toString()
    .padStart(2, '0');
  const remainingSeconds = (clamped % 60).toString().padStart(2, '0');
  return `${minutes}:${remainingSeconds}`;
}

export function sameSongIdentity(song: SongManifest, track: QueueItem): boolean {
  return song.artist === track.artist && song.album === track.album && song.title === track.title;
}

export function playableQueueItems(items: QueueItem[]): QueueItem[] {
  const filtered = items.filter(
    (item) => !['failed', 'cancelled', 'cancelling'].includes(item.status),
  );
  return filtered.filter(
    (item, index, all) =>
      all.findIndex((candidate) => candidate.task_id === item.task_id) === index,
  );
}

export function buildAnnouncementSingers(
  party: PartySessionService,
  taskId: string | null,
  isDuet: boolean,
): AnnouncementSinger[] {
  const toSinger = (profile: UserProfile): AnnouncementSinger => ({
    id: profile.id,
    name: profile.name,
    initials: profile.initials || profile.name.slice(0, 1).toUpperCase() || '?',
    accentColor: profile.accentColor,
    avatar: profile.avatar,
  });

  const hasExplicit = !!taskId && party.hasExplicitQueueAssignment(taskId);
  const primary = hasExplicit
    ? party.queueSinger(taskId, 'primary')
    : (taskId ? party.queueSinger(taskId, 'primary') : null) ?? party.currentSinger();
  const secondary = hasExplicit
    ? party.queueSinger(taskId, 'secondary')
    : (taskId ? party.queueSinger(taskId, 'secondary') : null) ??
      (isDuet ? party.currentDuetSinger() : null);

  const list: AnnouncementSinger[] = [];
  if (primary) list.push(toSinger(primary));
  if (secondary && secondary.id !== primary?.id) list.push(toSinger(secondary));
  return list;
}
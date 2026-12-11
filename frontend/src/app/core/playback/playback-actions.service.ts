import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { QueueService } from '../catalog/queue.service';
import { QueueItem } from '../catalog/queue.models';
import { LayoutService } from '../shell/layout.service';
import type { InstrumentStemId } from '../audio/audio-player.util';
import { CatalogService, SongRef, songCover, songKey } from '../catalog/catalog.service';
import { SongManifest, SongsService, songArtist, songTitle } from '../api/songs.service';
import { PartySessionService, QueueSingerAssignment } from '../party/party-session.service';
import { AssignmentAnchor, SongAssignmentService } from '../party/song-assignment.service';
import { ToastAvatar, ToastService } from '../shell/toast.service';
import { sizedImageUrl } from '../../shared/util/image-url';
import { preloadImage } from '../../shared/util/image-preload';

type StemFile = SongManifest['stems'][number];

export interface PlaybackStems {
  vocals: StemFile;
  instrumental: StemFile;
  backing?: StemFile;
  hasBackingVocals: boolean;
  instruments: { id: InstrumentStemId; label: string; file: StemFile }[];
}

const INSTRUMENT_STEM_DEFS: readonly { id: InstrumentStemId; label: string }[] = [
  { id: 'drums', label: 'Drums' },
  { id: 'bass', label: 'Bass' },
  { id: 'guitar', label: 'Guitar' },
  { id: 'piano', label: 'Piano' },
  { id: 'other', label: 'Other' },
];

const stemNamed = (
  stems: StemFile[],
  kind:
    | 'vocals'
    | 'lead vocals'
    | 'backing vocals'
    | 'instrumental'
    | InstrumentStemId,
): StemFile | undefined => {
  const pattern = kind.replace(/\s+/g, '\\s+');
  return stems.find((file) => new RegExp(`\\(${pattern}\\)\\.[a-z0-9]+$`, 'i').test(file.name));
};

/**
 * Resolves the optimal playback stems for a song:
 * - Full songs also expose separate (Drums), (Bass), (Guitar), (Piano), (Other) stems
 * - 3-stem Karaoke/Full songs use (Lead Vocals) + (Backing Vocals) + (Instrumental)
 * - 2-stem Basic songs fall back to (Vocals) + (Instrumental)
 */
export const findPlaybackStems = (stems: StemFile[]): PlaybackStems | null => {
  const instrumental = stemNamed(stems, 'instrumental');
  if (!instrumental) return null;

  const instruments: { id: InstrumentStemId; label: string; file: StemFile }[] = [];
  for (const def of INSTRUMENT_STEM_DEFS) {
    const file = stemNamed(stems, def.id);
    if (file) instruments.push({ id: def.id, label: def.label, file });
  }

  const lead = stemNamed(stems, 'lead vocals');
  const backing = stemNamed(stems, 'backing vocals');
  if (lead && backing) {
    return { vocals: lead, backing, instrumental, hasBackingVocals: true, instruments };
  }

  const vocals = stemNamed(stems, 'vocals') ?? lead;
  return vocals ? { vocals, instrumental, hasBackingVocals: false, instruments } : null;
};

export const hasAudioStems = (song: Pick<SongManifest, 'stems'>): boolean =>
  findPlaybackStems(song.stems) !== null;

export const isPlayable = (
  song: Pick<SongManifest, 'stems' | 'has_midi_karaoke' | 'midi_url' | 'is_midi_only'>,
): boolean =>
  hasAudioStems(song) ||
  Boolean((song.has_midi_karaoke || song.is_midi_only) && song.midi_url);

@Injectable({ providedIn: 'root' })
export class PlaybackActions {
  private readonly queue = inject(QueueService);
  private readonly songs = inject(SongsService);
  private readonly library = inject(CatalogService);
  private readonly layout = inject(LayoutService);
  private readonly party = inject(PartySessionService);
  private readonly router = inject(Router);
  private readonly assignmentService = inject(SongAssignmentService);
  private readonly toast = inject(ToastService);

  /** Replaces only the karaoke queue and starts the first song. Returns the created task IDs. */
  async playSongs(
    songs: SongManifest[],
    anchor?: AssignmentAnchor,
  ): Promise<string[]> {
    const playable = songs.filter(isPlayable);
    if (!playable.length) {
      this.toast.error('No playable songs selected.');
      return [];
    }

    for (const song of playable.slice(0, 2)) {
      void preloadImage(sizedImageUrl(songCover(song), 768));
    }

    const batchAnchor = this.assignmentService.captureAnchor(anchor);
    const total = playable.length;
    const staged: { song: SongManifest; assignment: QueueSingerAssignment }[] = [];
    let lastBatchSingerId: string | null = null;

    for (let i = 0; i < total; i++) {
      const song = playable[i];
      const assignment = await this.assignmentService.resolveAssignmentOrCancel(
        song,
        song.is_duet === true,
        batchAnchor,
        i + 1,
        total,
        false,
        undefined,
        { mode: 'add', turnAfterSingerId: lastBatchSingerId },
      );
      if (assignment === null) {
        return [];
      }
      if (assignment.primarySingerId) {
        lastBatchSingerId = assignment.primarySingerId;
      }
      staged.push({ song, assignment });
    }

    try {
      await firstValueFrom(this.queue.clearQueue(1));
      const createdTaskIds: string[] = [];
      let afterTaskId: string | null = null;
      let firstTaskId: string | null = null;

      for (const { song, assignment } of staged) {
        const result: { item: QueueItem } = await firstValueFrom(
          this.queue.addProcessedTrack(song, false, afterTaskId, true),
        );
        const item = result.item;
        this.party.setExplicitQueueAssignment(item.task_id, assignment);
        createdTaskIds.push(item.task_id);
        firstTaskId ??= item.task_id;
        afterTaskId = item.task_id;
      }

      this.songs.selectSong(playable[0], true, firstTaskId);
      await this.reorderQueueRoundRobin(createdTaskIds);
      void this.router.navigateByUrl('/');

      if (staged.length > 1) {
        this.toast.notify({
          slotKey: 'queue-add',
          kind: 'success',
          eyebrow: 'Playing queue',
          message: `Added ${staged.length} songs`,
          detail: `Starting with “${songTitle(staged[0].song)}”`,
          covers: this.collectCovers(staged.map((s) => s.song)),
          coverCount: staged.length,
          icon: 'queue',
          actions: [
            {
              label: 'Queue',
              dismissOnClick: true,
              onClick: () => this.layout.setQueueHovered(true),
            },
          ],
        });
      }

      return createdTaskIds;
    } catch (error) {
      console.error('Could not start playback:', error);
      this.toast.error('Could not add songs to the queue.');
      throw error;
    }
  }

  /** Enqueues songs sequentially through the assignment prompt and returns the created task IDs. */
  async enqueue(
    songs: SongRef[],
    afterTaskId: string | null = null,
    atFront = false,
    anchor?: AssignmentAnchor,
    skipRoundRobin = false,
  ): Promise<string[]> {
    if (!songs.length) return [];

    const batchAnchor = this.assignmentService.captureAnchor(anchor);
    const byKey = this.library.songByKey();
    if (atFront) {
      const firstSong = byKey.get(songKey(songs[0])) ?? (songs[0] as SongManifest);
      void preloadImage(sizedImageUrl(songCover(firstSong), 768));
    }

    let anchorTaskId = afterTaskId;
    let first = true;
    const createdTaskIds: string[] = [];
    const queuedSongs: SongManifest[] = [];
    const total = songs.length;
    let lastAssignment: QueueSingerAssignment | null = null;
    let lastBatchSingerId: string | null = null;

    try {
      for (let i = 0; i < total; i++) {
        const ref = songs[i];
        const fullSong = byKey.get(songKey(ref)) ?? (ref as SongManifest);
        const isDuet = fullSong.is_duet === true;
        const assignment = await this.assignmentService.resolveAssignmentOrCancel(
          fullSong,
          isDuet,
          batchAnchor,
          i + 1,
          total,
          false,
          undefined,
          { mode: 'add', turnAfterSingerId: lastBatchSingerId },
        );
        if (assignment === null) {
          break;
        }
        lastAssignment = assignment;
        if (assignment.primarySingerId) {
          lastBatchSingerId = assignment.primarySingerId;
        }

        const result: { item: QueueItem } = await firstValueFrom(
          this.queue.addProcessedTrack(ref, atFront && first && !anchorTaskId, anchorTaskId, true),
        );
        this.party.setExplicitQueueAssignment(result.item.task_id, assignment);
        createdTaskIds.push(result.item.task_id);
        queuedSongs.push(fullSong);
        anchorTaskId = result.item.task_id;
        first = false;
      }

      if (!createdTaskIds.length) {
        return [];
      }

      if (!atFront && !skipRoundRobin) {
        await this.reorderQueueRoundRobin(createdTaskIds);
      }

      const undoEnqueue = (): void => {
        for (const taskId of createdTaskIds) {
          this.party.removeQueueAssignment(taskId);
          this.queue.removeKaraokeTrack(taskId).subscribe({ error: () => undefined });
        }
        this.toast.toggle(
          'queue-add',
          createdTaskIds.length === 1
            ? 'Removed from queue'
            : `Removed ${createdTaskIds.length} songs from queue`,
          {
            category: 'queue',
            icon: 'trash',
            accentColor: '#94a3b8',
          },
        );
      };

      const covers = this.collectCovers(queuedSongs);
      const singerAvatar = lastAssignment ? this.primarySingerAvatar(lastAssignment) : undefined;

      if (createdTaskIds.length === 1) {
        const song = queuedSongs[0];
        const title = songTitle(song);
        const artist = songArtist(song);
        const label = lastAssignment ? this.singerLabel(lastAssignment) : null;
        this.toast.notify({
          slotKey: 'queue-add',
          kind: 'success',
          eyebrow: atFront ? 'Up next' : 'Added to queue',
          message: title,
          detail: label ? `For ${label}` : artist,
          covers,
          avatar: singerAvatar,
          icon: 'queue',
          actions: [
            {
              label: 'Undo',
              dismissOnClick: true,
              onClick: undoEnqueue,
            },
            {
              label: 'Queue',
              variant: 'primary',
              dismissOnClick: true,
              onClick: () => this.layout.setQueueHovered(true),
            },
          ],
        });
      } else {
        this.toast.notify({
          slotKey: 'queue-add',
          kind: 'success',
          eyebrow: atFront ? 'Up next' : 'Added to queue',
          message: `${createdTaskIds.length} songs queued`,
          detail: `Starting with “${songTitle(queuedSongs[0])}”`,
          covers,
          coverCount: createdTaskIds.length,
          icon: 'queue',
          actions: [
            {
              label: 'Undo',
              dismissOnClick: true,
              onClick: undoEnqueue,
            },
            {
              label: 'Queue',
              variant: 'primary',
              dismissOnClick: true,
              onClick: () => this.layout.setQueueHovered(true),
            },
          ],
        });
      }

      return createdTaskIds;
    } catch (error) {
      console.error('Could not enqueue songs:', error);
      this.toast.error(
        total === 1 ? `Could not add “${songs[0].title}” to queue.` : 'Could not add songs to queue.',
      );
      throw error;
    }
  }

  /** Reorders the karaoke queue into round-robin singer turns if enabled. */
  async reorderQueueRoundRobin(justAddedTaskIds: readonly string[] = []): Promise<void> {
    if (!this.party.roundRobinEnabled()) return;
    try {
      const snapshot = await firstValueFrom(this.queue.queue$);
      const existing = snapshot.karaoke_queue.map((i) => ({ task_id: i.task_id }));
      const existingSet = new Set(existing.map((i) => i.task_id));
      for (const id of justAddedTaskIds) {
        if (!existingSet.has(id)) existing.push({ task_id: id });
      }
      const ordered = this.party.computeRoundRobinOrder(
        existing,
        this.songs.currentQueueTaskId(),
      );
      if (ordered) {
        await firstValueFrom(this.queue.reorderKaraokeTracks(ordered));
        this.queue.refresh(true);
      }
    } catch (error) {
      console.warn('Could not apply round-robin queue order:', error);
    }
  }

  private collectCovers(songs: readonly SongManifest[]): string[] {
    const out: string[] = [];
    for (const song of songs) {
      const url = songCover(song);
      if (url && !out.includes(url)) {
        out.push(url);
        if (out.length >= 3) break;
      }
    }
    return out;
  }

  private primarySingerAvatar(assignment: QueueSingerAssignment): ToastAvatar | undefined {
    const roster = this.party.roster();
    const s1 = roster.find((s) => s.id === assignment.primarySingerId);
    if (!s1) return undefined;
    return {
      name: s1.name,
      initials: s1.initials,
      imageUrl: s1.avatar,
      accentColor: s1.accentColor,
    };
  }

  private singerLabel(assignment: QueueSingerAssignment): string | null {
    const roster = this.party.roster();
    const s1 = roster.find((s) => s.id === assignment.primarySingerId);
    const s2 = roster.find((s) => s.id === assignment.secondarySingerId);
    if (s1 && s2) return `${s1.name} & ${s2.name}`;
    return s1?.name ?? null;
  }
}
import { Injectable } from '@angular/core';

import type { UserProfile } from '../party/party-session.models';
import type { SongManifest } from '../api/songs.service';
import { recommendDuetKey } from '../party/vocal-classification';
import { rangeForDuetPart, scoreSoloFitPenalty } from '../party/vocal-fit';

export interface DuetPartMatch {
  part1SingerId: string | null;
  part2SingerId: string | null;
  matchedByVoice: boolean;
  anchorPart: 'primary' | 'secondary' | null;
}

@Injectable({ providedIn: 'root' })
export class DuetAnalyzerService {
  /**
   * Matches two singers to duet Part 1 (v1) and Part 2 (v2) using pre-analyzed vocal ranges.
   * When `preferredSingerId` is provided (e.g. active Voice Fit or next Round-Robin turn),
   * places that singer in whichever part fits their vocal range better and pairs them with
   * the most compatible partner in the session roster.
   */
  async analyzeDuetParts(
    song: SongManifest,
    singers: readonly UserProfile[],
    preferredSingerId?: string | null,
  ): Promise<DuetPartMatch> {
    if (singers.length === 0) {
      return {
        part1SingerId: null,
        part2SingerId: null,
        matchedByVoice: false,
        anchorPart: null,
      };
    }

    if (singers.length === 1) {
      return {
        part1SingerId: singers[0].id,
        part2SingerId: null,
        matchedByVoice: false,
        anchorPart: preferredSingerId === singers[0].id ? 'primary' : null,
      };
    }

    const duetSong: SongManifest = song.is_duet ? song : { ...song, is_duet: true };
    const preferred =
      preferredSingerId && singers.some((s) => s.id === preferredSingerId)
        ? preferredSingerId
        : null;

    const indexById = new Map(singers.map((s, idx) => [s.id, idx]));
    const part1Range = rangeForDuetPart(duetSong, 'v1');
    const part2Range = rangeForDuetPart(duetSong, 'v2');

    let bestPair: { s1: UserProfile; s2: UserProfile; cost: number } | null = null;

    for (let i = 0; i < singers.length; i++) {
      for (let j = 0; j < singers.length; j++) {
        if (i === j) continue;
        const s1 = singers[i];
        const s2 = singers[j];
        if (preferred && s1.id !== preferred && s2.id !== preferred) continue;

        const rec = recommendDuetKey(duetSong, s1, s2);
        if (!rec || rec.unanalyzed || rec.uncalibrated) continue;

        const gap = Math.abs(rec.shift1 - rec.shift2);
        const p1Penalty = scoreSoloFitPenalty(part1Range, s1);
        const p2Penalty = scoreSoloFitPenalty(part2Range, s2);
        const orderBias = (indexById.get(s1.id) ?? 0) * 0.04 + (indexById.get(s2.id) ?? 0) * 0.02;

        const cost =
          gap * 3.0 +
          Math.abs(rec.semitones) * 1.1 +
          (p1Penalty + p2Penalty) * 0.45 +
          (rec.hitsPhysicalLimit ? 14 : 0) +
          (rec.conflict ? 4 : 0) +
          orderBias;

        if (!bestPair || cost < bestPair.cost) {
          bestPair = { s1, s2, cost };
        }
      }
    }

    if (bestPair) {
      const anchorPart: 'primary' | 'secondary' | null = preferred
        ? bestPair.s1.id === preferred
          ? 'primary'
          : 'secondary'
        : null;
      return {
        part1SingerId: bestPair.s1.id,
        part2SingerId: bestPair.s2.id,
        matchedByVoice: true,
        anchorPart,
      };
    }

    // Fallback when song vocal range or singer calibration isn't available yet: keep turn order clean.
    if (preferred) {
      const prefIdx = indexById.get(preferred) ?? 0;
      const partner = singers[(prefIdx + 1) % singers.length];
      return {
        part1SingerId: preferred,
        part2SingerId: partner.id !== preferred ? partner.id : null,
        matchedByVoice: false,
        anchorPart: 'primary',
      };
    }

    return {
      part1SingerId: singers[0].id,
      part2SingerId: singers[1]?.id ?? null,
      matchedByVoice: false,
      anchorPart: null,
    };
  }
}
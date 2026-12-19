import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { API_URL } from './api-config';
import type { ScoringDifficulty } from './settings.models';

export interface PerformanceSemitoneBinPayload {
  midi: number;
  ms: number;
  acc: number;
  stab: number;
  confidence?: number;
  high_confidence?: boolean;
  recovered?: boolean;
  harmony?: boolean;
}

export interface PerformanceCreatePayload {
  singer_id: string;
  song_key: string;
  display_title?: string | null;
  display_artist?: string | null;
  score: number;
  pitch_accuracy: number;
  tone_stability: number;
  timing_phrasing: number;
  dynamics_range: number;
  key_shift: number;
  difficulty: ScoringDifficulty;
  reference_tier: number;
  scorable_ms: number;
  semitone_bins: PerformanceSemitoneBinPayload[];
}

export interface LearnedTessituraSummary {
  min_midi: number;
  max_midi: number;
  min_hz: number;
  max_hz: number;
  min_note: string;
  max_note: string;
  performance_count: number;
  total_ms: number;
  blend_weight: number;
}

export interface PerformanceRecord {
  id: number;
  singer_id: string;
  song_key: string;
  display_title: string | null;
  display_artist: string | null;
  played_at: number;
  score: number;
  pitch_accuracy: number;
  tone_stability: number;
  timing_phrasing: number;
  dynamics_range: number;
  key_shift: number;
  difficulty: ScoringDifficulty;
  reference_tier: number;
  scorable_ms: number;
  semitone_bins: { midi: number; ms: number; acc: number; stab: number }[];
}

export interface PerformanceSaveResponse {
  performance: PerformanceRecord;
  best_score: number;
  is_new_best: boolean;
  learned_tessitura: LearnedTessituraSummary | null;
}

export interface SingerSongBest {
  best_score: number;
  play_count: number;
  last_played_at: number;
}

export interface SingerHistoryResponse {
  singer_id: string;
  history: PerformanceRecord[];
  bests: Record<string, SingerSongBest>;
  learned_tessitura: LearnedTessituraSummary | null;
}

export interface SingerBestsResponse {
  singer_id: string;
  bests: Record<string, SingerSongBest>;
  learned_tessitura: LearnedTessituraSummary | null;
}

@Injectable({ providedIn: 'root' })
export class PerformancesService {
  private readonly http = inject(HttpClient);

  savePerformance(payload: PerformanceCreatePayload): Observable<PerformanceSaveResponse> {
    return this.http.post<PerformanceSaveResponse>(`${API_URL}/api/performances`, payload);
  }

  getSingerHistory(
    singerId: string,
    limit = 30,
    songKey?: string,
  ): Observable<SingerHistoryResponse> {
    let params = new HttpParams().set('limit', String(limit));
    if (songKey) {
      params = params.set('song_key', songKey);
    }
    return this.http.get<SingerHistoryResponse>(
      `${API_URL}/api/performances/singer/${encodeURIComponent(singerId)}`,
      { params },
    );
  }

  getSingerBests(singerId: string): Observable<SingerBestsResponse> {
    return this.http.get<SingerBestsResponse>(
      `${API_URL}/api/performances/singer/${encodeURIComponent(singerId)}/bests`,
    );
  }
}

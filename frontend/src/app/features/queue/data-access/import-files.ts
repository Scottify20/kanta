const AUDIO_EXTENSIONS = /\.(?:aac|aif|aiff|alac|flac|m4a|m4b|mp3|mp4|oga|ogg|opus|wav|wave|webm|wma)$/i;
const MIDI_EXTENSIONS = /\.(?:mid|midi|kar|rmi)$/i;
const ARCHIVE_EXTENSIONS = /\.(?:zip|rar|7z|tar|tgz|tbz2|txz|tar\.gz|tar\.bz2|tar\.xz)$/i;
const LYRICS_EXTENSIONS = /\.(?:ttml|lrc)$/i;
const LRC_TIMESTAMP_RE = /^\s*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/m;
const LEADING_KARAOKE_CODE_RE = /^\s*\d{5,7}(?:\s+-\s+|\s*[-_.]\s*|\s+)(.+?)\s*$/;

export function isMidiFile(file: Pick<File, 'name' | 'type'>): boolean {
  return MIDI_EXTENSIONS.test(file.name) || /^audio\/(?:midi|x-midi|sp-midi)$/i.test(file.type);
}

export function isArchiveFile(file: Pick<File, 'name' | 'type'>): boolean {
  return (
    ARCHIVE_EXTENSIONS.test(file.name) ||
    /^application\/(?:zip|x-zip-compressed|x-rar-compressed|vnd\.rar|x-7z-compressed|x-tar|gzip|x-gzip)$/i.test(
      file.type,
    )
  );
}

export interface AudioImportMetadata {
  artist: string;
  album: string;
  title: string;
}

type MediaStreams = {
  hasAudio?: boolean;
  hasVideo?: boolean;
  metadata?: AudioImportMetadata;
};

interface WebkitEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
}

interface WebkitFileEntry extends WebkitEntry {
  file(success: (file: File) => void, error?: (err: unknown) => void): void;
}

interface WebkitDirectoryReader {
  readEntries(success: (entries: WebkitEntry[]) => void, error?: (err: unknown) => void): void;
}

interface WebkitDirectoryEntry extends WebkitEntry {
  createReader(): WebkitDirectoryReader;
}

const droppedRelativePaths = new WeakMap<File, string>();

function relativePathOf(file: File): string {
  return droppedRelativePaths.get(file) ?? file.webkitRelativePath ?? '';
}

function readAllDirectoryEntries(reader: WebkitDirectoryReader): Promise<WebkitEntry[]> {
  return new Promise((resolve) => {
    const collected: WebkitEntry[] = [];
    const readNext = (): void => {
      reader.readEntries(
        (batch) => {
          if (!batch.length) {
            resolve(collected);
            return;
          }
          collected.push(...batch);
          readNext();
        },
        () => resolve(collected),
      );
    };
    readNext();
  });
}

async function traverseEntry(entry: WebkitEntry, prefix = ''): Promise<File[]> {
  if (entry.isFile) {
    return new Promise((resolve) => {
      (entry as WebkitFileEntry).file(
        (file) => {
          const rel = prefix ? `${prefix}/${file.name}` : file.name;
          droppedRelativePaths.set(file, rel);
          resolve([file]);
        },
        () => resolve([]),
      );
    });
  }
  if (entry.isDirectory) {
    const dirName = entry.name;
    if (dirName.startsWith('.') || dirName === 'System Volume Information') return [];
    const nextPrefix = prefix ? `${prefix}/${dirName}` : dirName;
    const entries = await readAllDirectoryEntries((entry as WebkitDirectoryEntry).createReader());
    const nested = await Promise.all(entries.map((child) => traverseEntry(child, nextPrefix)));
    return nested.flat();
  }
  return [];
}

/**
 * Recursively collects files from a drop event (supporting dropped folders and nested subfolders).
 * Captures DataTransfer entries synchronously before any async traversal so browsers do not clear them.
 */
export async function extractDroppedFiles(dataTransfer: DataTransfer | null): Promise<File[]> {
  if (!dataTransfer) return [];
  const fallbackFiles = Array.from(dataTransfer.files ?? []);
  const items = Array.from(dataTransfer.items ?? []);
  const entries: WebkitEntry[] = [];
  for (const item of items) {
    const withEntry = item as unknown as { webkitGetAsEntry?: () => WebkitEntry | null };
    const entry = typeof withEntry.webkitGetAsEntry === 'function' ? withEntry.webkitGetAsEntry() : null;
    if (entry) entries.push(entry);
  }

  if (!entries.length) return fallbackFiles;
  const collected = (await Promise.all(entries.map((entry) => traverseEntry(entry)))).flat();
  return collected.length ? collected : fallbackFiles;
}

function inferMidiMetadata(file: File): AudioImportMetadata {
  const rawStem = file.name.replace(/\.[^/.]+$/, '').replace(/_/g, ' ').trim();
  const codeMatch = LEADING_KARAOKE_CODE_RE.exec(rawStem);
  if (codeMatch) {
    const remainder = codeMatch[1].trim();
    const lastSep = remainder.lastIndexOf(' - ');
    if (lastSep > 0) {
      return {
        title: remainder.slice(0, lastSep).trim() || remainder,
        artist: remainder.slice(lastSep + 3).trim() || 'Unknown Artist',
        album: 'MIDI Karaoke',
      };
    }
    return { artist: 'Unknown Artist', album: 'MIDI Karaoke', title: remainder || rawStem };
  }
  if (rawStem.includes(' - ')) {
    const [artist, ...rest] = rawStem.split(' - ');
    return {
      artist: artist.trim() || 'Unknown Artist',
      album: 'MIDI Karaoke',
      title: rest.join(' - ').trim() || rawStem,
    };
  }
  return { artist: 'Unknown Artist', album: 'MIDI Karaoke', title: rawStem || file.name };
}

async function inspectAudio(file: File): Promise<MediaStreams> {
  const { parseBlob } = await import('music-metadata');
  const { format, common } = await parseBlob(file, { skipCovers: true });
  const fallbackTitle = file.name.replace(/\.[^/.]+$/, '');
  return {
    hasAudio: format.hasAudio,
    hasVideo: format.hasVideo,
    metadata: {
      artist: (common.artist || 'Unknown Artist').trim() || 'Unknown Artist',
      album: (common.album || 'Unknown Album').trim() || 'Unknown Album',
      title: (common.title || fallbackTitle).trim() || fallbackTitle,
    },
  };
}

export async function filterImportFiles(files: readonly File[], inspect = inspectAudio): Promise<{
  files: File[];
  skipped: File[];
  errors: { file: File; message: string }[];
  metadata: Map<File, AudioImportMetadata>;
}> {
  const results: ({ kind: 'accepted' | 'skipped' } | { kind: 'error'; message: string })[] = [];
  const metadata = new Map<File, AudioImportMetadata>();
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      if (LYRICS_EXTENSIONS.test(file.name)) {
        results[index] = { kind: 'accepted' };
        continue;
      }
      if (isArchiveFile(file)) {
        results[index] = { kind: 'accepted' };
        continue;
      }
      if (isMidiFile(file)) {
        results[index] = { kind: 'accepted' };
        metadata.set(file, inferMidiMetadata(file));
        continue;
      }
      if (!AUDIO_EXTENSIONS.test(file.name) && !file.type.startsWith('audio/')) {
        results[index] = { kind: 'skipped' };
        continue;
      }
      try {
        const inspected = await inspect(file);
        if (inspected.hasVideo) {
          results[index] = { kind: 'skipped' };
        } else if (inspected.hasAudio) {
          results[index] = { kind: 'accepted' };
          if (inspected.metadata) metadata.set(file, inspected.metadata);
        } else {
          results[index] = { kind: 'error', message: 'No audio or video stream found.' };
        }
      } catch (error) {
        results[index] = {
          kind: 'error',
          message: error instanceof Error ? error.message : 'Could not inspect audio streams.',
        };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(files.length, 3) }, () => worker()));
  return {
    files: files.filter((_, index) => results[index].kind === 'accepted'),
    skipped: files.filter((_, index) => results[index].kind === 'skipped'),
    errors: files.flatMap((file, index) => {
      const result = results[index];
      return result.kind === 'error' ? [{ file, message: result.message }] : [];
    }),
    metadata,
  };
}

export interface ImportMatch {
  audio: File;
  lyrics?: File;
  ambiguous: boolean;
  isMidi?: boolean;
  isArchive?: boolean;
}

export function matchImportFiles(files: readonly File[]): {
  matches: ImportMatch[];
  unmatchedLyrics: File[];
} {
  const lyricsFiles = files.filter((file) => LYRICS_EXTENSIONS.test(file.name));
  const archiveFiles = files.filter(
    (file) => !LYRICS_EXTENSIONS.test(file.name) && isArchiveFile(file),
  );
  const midiFiles = files.filter(
    (file) => !LYRICS_EXTENSIONS.test(file.name) && !isArchiveFile(file) && isMidiFile(file),
  );
  const audioFiles = files.filter(
    (file) =>
      !LYRICS_EXTENSIONS.test(file.name) &&
      !isArchiveFile(file) &&
      !isMidiFile(file) &&
      (AUDIO_EXTENSIONS.test(file.name) || file.type.startsWith('audio/')),
  );
  const key = (file: File): string => {
    const rel = relativePathOf(file).replace(/\\/g, '/');
    const directory = rel.split('/').slice(0, -1).join('/').toLocaleLowerCase();
    const stem = file.name.replace(/\.[^/.]+$/, '').toLocaleLowerCase();
    return `${directory}\0${stem}`;
  };

  const lyricsByKey = new Map<string, File[]>();
  const audioCounts = new Map<string, number>();
  for (const lyrics of lyricsFiles) {
    const name = key(lyrics);
    lyricsByKey.set(name, [...(lyricsByKey.get(name) ?? []), lyrics]);
  }
  for (const audio of audioFiles) {
    const name = key(audio);
    audioCounts.set(name, (audioCounts.get(name) ?? 0) + 1);
  }

  const usedLyrics = new Set<File>();
  const audioMatches = audioFiles.map((audio): ImportMatch => {
    const name = key(audio);
    const lyrics = lyricsByKey.get(name) ?? [];
    lyrics.forEach((file) => usedLyrics.add(file));
    const ttml = lyrics.filter((file) => /\.ttml$/i.test(file.name));
    const preferred = ttml.length ? ttml : lyrics;
    const ambiguous = preferred.length > 1 || (preferred.length > 0 && (audioCounts.get(name) ?? 0) > 1);
    return { audio, lyrics: ambiguous ? undefined : preferred[0], ambiguous, isMidi: false };
  });

  const midiMatches: ImportMatch[] = midiFiles.map((midi) => ({
    audio: midi,
    ambiguous: false,
    isMidi: true,
  }));

  const archiveMatches: ImportMatch[] = archiveFiles.map((archive) => ({
    audio: archive,
    ambiguous: false,
    isMidi: false,
    isArchive: true,
  }));

  return {
    matches: [...audioMatches, ...midiMatches, ...archiveMatches],
    unmatchedLyrics: lyricsFiles.filter((file) => !usedLyrics.has(file)),
  };
}

async function scoreLyricsFile(file: File | undefined): Promise<number> {
  if (!file) return 0;
  try {
    const text = await file.text();
    if (/\.ttml$/i.test(file.name)) {
      const spanMatches = text.match(/<span\b[^>]*\bbegin=/gi)?.length ?? 0;
      const pMatches = text.match(/<p\b[^>]*\bbegin=/gi)?.length ?? 0;
      if (spanMatches >= 4) return 3000 + Math.min(spanMatches, 999);
      if (pMatches >= 2) return 2000 + Math.min(pMatches, 999);
      return 0;
    }
    if (/\.lrc$/i.test(file.name) && LRC_TIMESTAMP_RE.test(text)) {
      const lineCount = text.match(/^\s*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/gm)?.length ?? 0;
      return 1000 + Math.min(lineCount, 999);
    }
  } catch {
    return 0;
  }
  return 0;
}

function normalizeTagKey(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
}

/**
 * Deduplicates songs across subfolders within a single import batch, keeping one audio file
 * per (artist, album, title) and pairing it with the highest-quality lyrics file found.
 * MIDI/KAR and archive files are keyed separately so mixed drops import cleanly.
 */
export async function deduplicateImportMatches(
  matches: readonly ImportMatch[],
  metadataByFile: ReadonlyMap<File, AudioImportMetadata>,
): Promise<{ unique: ImportMatch[]; duplicates: number }> {
  const groups = new Map<string, ImportMatch[]>();

  for (const match of matches) {
    let identity: string;
    if (match.isArchive) {
      identity = `archive\0${match.audio.name.toLocaleLowerCase()}\0${match.audio.size}`;
    } else {
      const prefix = match.isMidi ? 'midi\0' : 'audio\0';
      const meta = metadataByFile.get(match.audio);
      identity = meta
        ? `${prefix}${normalizeTagKey(meta.artist)}\0${normalizeTagKey(meta.album)}\0${normalizeTagKey(meta.title)}`
        : `${prefix}file\0${match.audio.name.replace(/\.[^/.]+$/, '').toLocaleLowerCase()}`;
    }
    const list = groups.get(identity);
    if (list) list.push(match);
    else groups.set(identity, [match]);
  }

  const unique: ImportMatch[] = [];
  let duplicates = 0;

  for (const group of groups.values()) {
    if (group.length === 1) {
      unique.push(group[0]);
      continue;
    }
    duplicates += group.length - 1;
    if (group[0].isArchive) {
      unique.push(group[0]);
      continue;
    }
    if (group[0].isMidi) {
      const bestMidi = group.find((m) => /\.kar$/i.test(m.audio.name)) ?? group[0];
      unique.push(bestMidi);
      continue;
    }
    const bestAudioMatch =
      group.find((m) => /\.(?:flac|wav|alac|aiff?)$/i.test(m.audio.name)) ?? group[0];

    let bestLyrics: File | undefined;
    let bestScore = 0;
    for (const candidate of group) {
      if (!candidate.lyrics) continue;
      const score = await scoreLyricsFile(candidate.lyrics);
      if (score > bestScore) {
        bestScore = score;
        bestLyrics = candidate.lyrics;
      }
    }

    unique.push({
      audio: bestAudioMatch.audio,
      lyrics: bestLyrics ?? bestAudioMatch.lyrics,
      ambiguous: group.every((m) => m.ambiguous) && !bestLyrics,
      isMidi: false,
    });
  }

  return { unique, duplicates };
}
export const DEFAULT_ARTIST_DELIMITER_LIST = ['&', ',', ';', '/', '+', 'feat.', 'ft.'];
export const DEFAULT_GENRE_DELIMITER_LIST = [',', ';', '/', '|'];
export const DEFAULT_ARTIST_DELIMITERS = DEFAULT_ARTIST_DELIMITER_LIST.join('\n');
export const DEFAULT_GENRE_DELIMITERS = DEFAULT_GENRE_DELIMITER_LIST.join('\n');

/** Well-known artist/band & genre names that contain delimiter characters and must never be split. */
export const PROTECTED_METADATA_NAMES: readonly string[] = [
  'Ben&Ben',
  'Ben & Ben',
  'AC/DC',
  'Earth, Wind & Fire',
  'Crosby, Stills, Nash & Young',
  'Crosby, Stills & Nash',
  'Emerson, Lake & Palmer',
  'Peter, Paul and Mary',
  'Daryl Hall & John Oates',
  'Hall & Oates',
  'Simon & Garfunkel',
  'Florence + the Machine',
  'Tyler, The Creator',
  'Brooks & Dunn',
  'Dan + Shay',
  'Tegan and Sara',
  'Tegan & Sara',
  'Coheed and Cambria',
  'Coheed & Cambria',
  'Belle & Sebastian',
  'Angus & Julia Stone',
  'Of Mice & Men',
  'Mumford & Sons',
  'Of Monsters and Men',
  'KC & the Sunshine Band',
  'Kool & the Gang',
  'Hootie & the Blowfish',
  'Sly & the Family Stone',
  'Tom Petty and the Heartbreakers',
  'Huey Lewis and the News',
  'Bob Marley & the Wailers',
  'Nick Cave & the Bad Seeds',
  'Siouxsie and the Banshees',
  'Ike & Tina Turner',
  'Sonny & Cher',
  'Captain & Tennille',
  'Ashford & Simpson',
  'Peaches & Herb',
  'Womack & Womack',
  'Macklemore & Ryan Lewis',
  'Above & Beyond',
  'Chase & Status',
  'Tears for Fears',
  'Sugar & Spice',
  'Side A',
  'Freestyle',
  'R&B',
  'Rock & Roll',
  'Rhythm & Blues',
  'Drum & Bass',
  'R&B/Soul',
  'Hip-Hop/Rap',
];

const PLACEHOLDER_NAMES = new Set([
  'unknown artist',
  'unknown album',
  'unknown genre',
  'midi karaoke',
]);

/** Matches identical-word ampersand names like "Ben&Ben" or "Womack&Womack" so they never collapse to one half. */
const IDENTICAL_AMP_RE = /(?<![\p{L}\p{N}])([\p{L}\p{N}]{2,})&\1(?![\p{L}\p{N}])/giu;

const FEAT_WRAPPED_RE =
  /[\(\[\{]\s*(?:(?:feat\.?|ft\.?|featuring|with)\s+)([^)\]\}]*?)\s*[\)\]\}]/giu;

let activeCustomProtectedNames: readonly string[] = [];
let cachedProtectedKey = '';
let cachedProtectedRegex: RegExp | null = null;

/** Updates the active user-configured protected names used across all catalog splitters. */
export function setCustomProtectedMetadataNames(names: readonly string[]): void {
  activeCustomProtectedNames = names.map((s) => s.trim()).filter(Boolean);
}

function buildProtectedRegex(extraProtected?: readonly string[]): RegExp {
  const custom = extraProtected ?? activeCustomProtectedNames;
  const merged = custom.length
    ? [...PROTECTED_METADATA_NAMES, ...custom.map((s) => s.trim()).filter(Boolean)]
    : PROTECTED_METADATA_NAMES;
  const key = merged.join('\u0000');
  if (cachedProtectedRegex && cachedProtectedKey === key) {
    return cachedProtectedRegex;
  }
  const unique = [...new Set(merged)].sort((a, b) => b.length - a.length);
  const pattern = unique
    .map((name) => {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return `(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`;
    })
    .join('|');
  cachedProtectedKey = key;
  cachedProtectedRegex = new RegExp(pattern, 'giu');
  return cachedProtectedRegex;
}

const stripDiacritics = (value: string): string =>
  value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

export const metadataValueKey = (value: string): string =>
  stripDiacritics(value.normalize('NFKC'))
    .replace(/\u2019|`/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase();

/**
 * Canonical artist key: merges accented/unaccented spellings ("Michael Bublé" == "Michael Buble",
 * "Beyoncé" == "Beyonce") and leading "The " ("Beatles" == "The Beatles").
 */
export const canonicalArtistKey = (value: string): string => {
  const base = metadataValueKey(value);
  if (base.startsWith('the ') && base.length > 4) {
    return base.slice(4).trim();
  }
  return base;
};

export const isUnknownPlaceholder = (value: string | null | undefined): boolean =>
  PLACEHOLDER_NAMES.has(metadataValueKey(value ?? ''));

export const isAlbumPlaceholder = (value: string | null | undefined): boolean => {
  const key = metadataValueKey(value ?? '');
  return !key || key === 'unknown album' || key === 'midi karaoke';
};

/** Pick the richer display spelling when merging two canonical-equal artist names. */
export const preferArtistDisplayName = (current: string, candidate: string): string => {
  if (!current) return candidate;
  if (!candidate) return current;
  const curHasAccent = stripDiacritics(current) !== current;
  const candHasAccent = stripDiacritics(candidate) !== candidate;
  if (candHasAccent !== curHasAccent) return candHasAccent ? candidate : current;
  const curHasThe = /^the\s+/i.test(current.trim());
  const candHasThe = /^the\s+/i.test(candidate.trim());
  if (candHasThe !== curHasThe) return candHasThe ? candidate : current;
  return candidate.length > current.length ? candidate : current;
};

export function splitMetadataValues(
  value: string | null | undefined,
  delimiters: string | readonly string[],
  mode: 'artist' | 'genre' = 'artist',
  extraProtected?: readonly string[],
): string[] {
  const raw = value?.trim() ?? '';
  if (!raw) return [];

  // 1. Protect known multi-word names & identical-side ampersand names (e.g. Ben&Ben, AC/DC).
  const saved: string[] = [];
  const maskMatch = (match: string): string => {
    const idx = saved.push(match) - 1;
    return `\uE000${idx}\uE000`;
  };
  let text = raw.replace(buildProtectedRegex(extraProtected), maskMatch);
  text = text.replace(IDENTICAL_AMP_RE, maskMatch);

  // 2. Unwrap parenthesized guest credits like "Artist (feat. Guest)" so no dangling ")" remains.
  text = text.replace(FEAT_WRAPPED_RE, ' , $1 ');

  const tokens =
    typeof delimiters !== 'string'
      ? delimiters.map((token) => token.trim()).filter(Boolean)
      : delimiters.includes('\n')
        ? delimiters.split(/\r?\n/).map((token) => token.trim()).filter(Boolean)
        : [...delimiters];

  const tokenSet = new Set(tokens);
  if (
    [...tokenSet].some((t) => {
      const low = t.toLowerCase().replace(/\.$/, '');
      return low === 'feat' || low === 'ft';
    }) &&
    ![...tokenSet].some((t) => t.toLowerCase() === 'featuring')
  ) {
    tokenSet.add('featuring');
  }

  const regexParts = [...tokenSet]
    .sort((a, b) => b.length - a.length)
    .map((token) => {
      if (/^[A-Za-z]/.test(token)) {
        // Word-bounded alphabetic delimiters (e.g. "feat."/"feat", "ft."/"ft", "and", "vs.") never split inside words.
        if (token.endsWith('.')) {
          const stem = token.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return `(?:^|\\s)${stem}(?:\\.(?=\\s|$)|(?=\\s))`;
        }
        const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return `(?:^|\\s)${esc}(?:\\.(?=\\s|$)|(?=\\s|[.,;)]))`;
      }
      const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return `\\s*${esc}\\s*`;
    });

  const parts = regexParts.length
    ? text.split(new RegExp(`(?:${regexParts.join('|')})`, 'giu'))
    : [text];

  const keyFn = mode === 'artist' ? canonicalArtistKey : metadataValueKey;
  const seen = new Set<string>();
  const out: string[] = [];

  for (const part of parts) {
    const restored = part.replace(/\uE000(\d+)\uE000/g, (_, idxStr: string) => saved[Number(idxStr)] ?? '');
    const label = restored.replace(/^[\s(\[{,;/+&]+|[\s)\]},;/+&]+$/g, '').replace(/\s+/g, ' ').trim();
    const key = keyFn(label);
    if (!label || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out.length ? out : [raw];
}
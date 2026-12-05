import type { Lyric } from '@braccato/parsers';

const CREDIT_WINDOW_START = 45;
const CREDIT_WINDOW_END = 20;

const EN_ROLE =
  '(?:title|song(?:\\s*title)?|track|artist|singer|performer|performed|album|original(?:\\s*artist)?|' +
  'lyrics?|lyricist|words?|written|writers?|songwriters?|composed?|composers?|music|' +
  'produced?|producers?|executive\\s+producers?|co-?producers?|arranged?|arrangers?|' +
  'orchestrat(?:ion|ed)|mixed|mixing|mixer|mastered|mastering|engineer(?:ed|s)?|' +
  'recording|recorded(?:\\s+(?:by|at))?|studio|vocals?|vocalist|lead\\s+vocals?|' +
  'back(?:ing|ground)\\s+vocals?|harmon(?:y|ies)|chorus|guitars?|(?:acoustic|electric)\\s+guitar|' +
  'bass|drums?|percussion|keyboards?|keys|piano|strings?|synths?|synthesizer|programming|' +
  'beats?|instrumental|publisher|publishing|sub-?publisher|label|record\\s+label|copyright|' +
  'licen[cs](?:e|ed)|isrc|op|sp|sync(?:ed)?|lrc|subtitles?|transcribed|translat(?:ion|ed)|' +
  'credits?|special\\s+thanks|thanks|featuring|feat\\.?|by)';

const CJK_MULTI_ROLE =
  '(?:作[词詞]|作曲|[编編]曲|[词詞]曲|配唱[制製]作人?|[执執]行[制製]作人?|[联聯]合[制製]作人?|' +
  '音[乐樂][制製]作人?|[制製]作人?|[制製]作[团團][队隊]|[制製]作公司|唱片公司|[经經][纪紀]公司|工作室|' +
  '演唱|原唱|主唱|翻唱|歌手|人[声聲]|和[声聲][编編][写寫]|和[声聲][设設][计計]|和[声聲]|和音|伴唱|' +
  '[电電]吉他|木吉他|吉他|箱琴|[贝貝]斯|[贝貝]司|架子鼓|打[击擊][乐樂]|[键鍵][盘盤]|[钢鋼]琴|合成器|' +
  '弦[乐樂][编編][写寫]|弦[乐樂][监監][制製]|弦[乐樂]|大提琴|小提琴|[萨薩]克斯|小[号號]|笛子|古[筝箏]|二胡|琵琶|' +
  '[乐樂]器|演奏|[乐樂][队隊]|人[声聲][录錄]音|[乐樂]器[录錄]音|[录錄]音[师師]|[录錄]音室|[录錄]音棚|[录錄]音|' +
  '分[轨軌]混音|[贴貼]唱混音|混音[师師]|混音室|混音棚|混音|' +
  '母[带帶][处處]理|母[带帶][后後]期|母[带帶]工程[师師]?|母[带帶][制製]作|母[带帶][师師]|母[带帶]|' +
  '音[频頻][编編][辑輯]|人[声聲][编編][辑輯]|修音|[后後]期[制製]作|[后後]期|[声聲]音[设設][计計]|音效|' +
  '[监監][制製]|[总總]策[划劃]|策[划劃]|企[划劃]|[艺藝]人[统統][筹籌]|[项項]目[统統][筹籌]|[制製]作[统統][筹籌]|[统統][筹籌]|' +
  '[联聯]合出品|出品人?|出品方|[发發]行方|[发發]行|宣[发發]|宣[传傳]|推[广廣]|[营營][销銷]|文案|' +
  '封面[设設][计計]|封面|[视視][觉覺][设設][计計]|[视視][觉覺]|美[术術]|曲[绘繪]|[题題]字|' +
  '特[别別][鸣鳴][谢謝]|特[别別]感[谢謝]|[鸣鳴][谢謝]|' +
  '[词詞]曲版[权權]|[词詞]曲代理|版[权權]提供|版[权權]方|版[权權]|' +
  '音[乐樂][总總][监監]|[制製]作[总總][监監]|[艺藝][术術][总總][监監]|' +
  '歌[词詞]翻[译譯]|翻[译譯]|[译譯][词詞]|校[对對]|字幕|[时時][间間][轴軸]|打[轴軸]|' +
  '[滚滾][动動]歌[词詞][制製]作|歌[词詞][制製]作|LRC[制製]作|' +
  '歌唱|アーティスト|タイトル|収録|작사|작곡|편곡|노래|보컬|프로듀서|믹싱|마스터링)';

const CJK_SINGLE_ROLE = '(?:[词詞]|曲|歌|唱|[编編]|[录錄]|混|[监監]|鼓)';

const ROLE_TOKEN = `(?:${EN_ROLE}|${CJK_MULTI_ROLE}|${CJK_SINGLE_ROLE})`;

/** Explicit key-value credit lines: "Lyrics by: …", "作词/作曲：…", "OP/SP: …", "混音 : …" */
const COLON_CREDIT_LINE = new RegExp(
  `^(?:\\[|\\(|（|【)?\\s*${ROLE_TOKEN}(?:\\s*(?:by|&|and|[\\/、·,，+])\\s*${ROLE_TOKEN}?)*\\s*[:：]`,
  'i',
);

/** Multi-character CJK credit lines separated by whitespace or dash without a colon: "作词 周杰伦", "编曲 - xxx" */
const CJK_SPACE_CREDIT_LINE = new RegExp(
  `^(?:\\[|\\(|（|【)?\\s*${CJK_MULTI_ROLE}(?:\\s*[\\/、·,，+]\\s*${CJK_MULTI_ROLE})*(?:\\s+|\\s*[-–—－]\\s*)\\S+`,
  'i',
);

/** English credit lines without a colon near track edges: "Written by …", "Mixed & mastered by …" */
const EN_BY_CREDIT_LINE =
  /^(?:\[|\()?\s*(?:lyrics?|words?|written|composed?|music|produced?|arranged?|mixed|mastered|engineered|recorded|performed|sung|vocals?|synced?|lrc|subtitles?|transcribed|translated)(?:\s*(?:&|and|\/|,)\s*(?:lyrics?|words?|written|composed?|music|produced?|arranged?|mixed|mastered|engineered|recorded|performed|sung|vocals?))*\s+by\s+\S+/i;

/** Copyright, provider watermarks, and instrumental placeholder notices (safe to strip anywhere). */
const DISCLAIMER_OR_STUB_LINE =
  /(?:^[©℗]\s*\d{0,4}|all\s+rights\s+reserved|未[经經]著作[权權]人[书書]面[许許]可|版[权權]所有|本歌曲商用授[权權]|本作品[声聲]明|^[纯純]音[乐樂][，,\s]*[请請敬].{0,6}欣[赏賞]|^(?:QQ音[乐樂]|[网網]易[云雲]音[乐樂]|酷狗音[乐樂]|酷我音[乐樂]|[腾騰][讯訊]音[乐樂]|LRC歌[词詞]由))/i;

const TITLE_ARTIST_LINE = /^[^?!？！。]{1,90}\s+[-–—－]\s+[^?!？！。]{1,90}$/;
const BOOK_TITLE_HEADER = /^[《「『].{1,80}[》」』](?:\s*[-–—－]\s*.{1,80})?$/;

function normalizeLineText(line: Lyric): string {
  const raw =
    line.words?.trim() ||
    (line.parts?.length ? line.parts.map((part) => part.words).join('') : '');
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCreditText(text: string): boolean {
  if (!text) return false;
  return (
    DISCLAIMER_OR_STUB_LINE.test(text) ||
    COLON_CREDIT_LINE.test(text) ||
    CJK_SPACE_CREDIT_LINE.test(text) ||
    EN_BY_CREDIT_LINE.test(text)
  );
}

/**
 * Strips provider credit/header metadata lines from parsed lyrics in memory for display.
 * Never mutates source files on disk; works on both word-synced TTML and line-synced LRC.
 */
export function stripLyricMetadata(lyrics: Lyric[]): Lyric[] {
  if (!lyrics.length) return lyrics;

  const lastIndex = lyrics.length - 1;
  let strippedLeadingCredits = false;

  const filtered = lyrics.filter((line, index) => {
    const text = normalizeLineText(line);
    if (!text) return true;

    if (DISCLAIMER_OR_STUB_LINE.test(text)) {
      if (index < CREDIT_WINDOW_START) strippedLeadingCredits = true;
      return false;
    }

    const nearStart = index < CREDIT_WINDOW_START;
    const nearEnd = lastIndex - index < CREDIT_WINDOW_END;
    if ((nearStart || nearEnd) && isCreditText(text)) {
      if (nearStart) strippedLeadingCredits = true;
      return false;
    }

    return true;
  });

  // Drop leading "Title - Artist" or "《Title》" header lines before the first real vocal line.
  let start = 0;
  while (start < filtered.length - 1 && start < 2) {
    const candidate = filtered[start];
    const text = normalizeLineText(candidate);
    const earlyTimestamp = (candidate.startTimeMs ?? 0) < 15_000;
    const looksLikeHeader =
      TITLE_ARTIST_LINE.test(text) || BOOK_TITLE_HEADER.test(text);
    if ((earlyTimestamp || strippedLeadingCredits) && looksLikeHeader) {
      start++;
    } else {
      break;
    }
  }

  return start > 0 ? filtered.slice(start) : filtered;
}
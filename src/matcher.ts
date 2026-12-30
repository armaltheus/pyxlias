import type { TrackMatchCandidate, TrackMatchQuery } from "./types";

const COMBINING_MARKS = /\p{Mn}+/gu;
const WORD_REGEX = /[\p{L}\p{N}]+/gu;

const VERSION_PATTERNS = [
  /\bremix\b/,
  /\blive\b/,
  /\bacoustic\b/,
  /\binstrumental\b/,
  /\bkaraoke\b/,
  /\bslowed\b/,
  /\bsped\s*up\b/,
  /\bnightcore\b/,
  /\bcover\b/,
  /\bdemo\b/,
  /\bextended\b/,
  /\bvip\b/,
  /\brework\b/,
  /\bbootleg\b/,
  /\bmashup\b/,
  /\bstripped\b/,
  /\bunplugged\b/,
  /\b8d\b/,
  /\breverb\b/,
];

const EDITION_PATTERNS = [
  /\bdeluxe\b/,
  /\bremaster(?:ed)?\b/,
  /\bexplicit\b/,
  /\bclean\b/,
  /\bmono\b/,
  /\bstereo\b/,
  /\bbonus(?:\s+track)?\b/,
  /\bradio\s+edit\b/,
];

const FEAT_SPLIT_REGEX = /\s*(?:,|&|\b(?:feat\.?|ft\.?|featuring|with|x)\b)\s*/i;

export function foldText(text: string): string {
  const nfkd = text.normalize("NFKD");
  // Recompose after removing combining marks so Korean stays syllabic and Japanese keeps dakuten/handakuten.
  const noMarks = nfkd.replace(COMBINING_MARKS, "").normalize("NFC");
  return noMarks
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u00A0/g, " ")
    .replace(/[\u0111\u0110]/g, "d")
    .toLowerCase()
    .trim();
}

export function coreTitle(title: string): string {
  let t = foldText(title);
  t = t.replace(/[(\[](?:feat|ft|featuring|with|prod)\.?\s[^)\]]*[)\]]/g, " ");
  t = t.replace(
    /\s-\s.*\b(?:remaster(?:ed)?|official|video|audio|lyrics?|visuali[sz]er|mv|m\/v|hd|4k|hq|topic)\b.*$/g,
    " ",
  );
  t = t.replace(
    /[(\[][^)\]]*\b(?:remaster(?:ed)?|official|video|audio|lyrics?|visuali[sz]er|mv|m\/v|explicit|clean|hd|4k|hq|bonus\s+track|deluxe(?:\s+edition)?)\b[^)\]]*[)\]]/g,
    " ",
  );
  t = t.replace(/\b(?:feat|ft|featuring)\.?\s.*$/g, " ");
  return words(t).join(" ");
}

export function words(text: string): string[] {
  return text.match(WORD_REGEX) ?? [];
}

function tokenF1(a: string, b: string): number {
  const wa = new Set(words(a));
  const wb = new Set(words(b));
  if (wa.size === 0 || wb.size === 0) return 0;
  let overlap = 0;
  for (const w of wa) {
    if (wb.has(w)) overlap++;
  }
  const recallA = overlap / wa.size;
  const recallB = overlap / wb.size;
  return recallA + recallB === 0 ? 0 : (2 * recallA * recallB) / (recallA + recallB);
}

function bigramDice(a: string, b: string): number {
  const sa = a.replace(/\s+/g, "");
  const sb = b.replace(/\s+/g, "");
  if (sa.length < 2 || sb.length < 2) return sa === sb ? 1 : 0;

  const counts = new Map<string, number>();
  for (let i = 0; i < sa.length - 1; i++) {
    const bg = sa.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }

  let overlap = 0;
  for (let i = 0; i < sb.length - 1; i++) {
    const bg = sb.slice(i, i + 2);
    const c = counts.get(bg) ?? 0;
    if (c > 0) {
      counts.set(bg, c - 1);
      overlap++;
    }
  }
  return (2 * overlap) / (sa.length - 1 + (sb.length - 1));
}

function levenshteinSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;
  if (Math.max(m, n) > 200) return bigramDice(a, b);

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return 1 - prev[n] / Math.max(m, n);
}

export function titleSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const f1 = tokenF1(a, b);
  const dice = bigramDice(a, b);
  const edit = levenshteinSimilarity(a, b);
  const containment =
    a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))
      ? (Math.min(a.length, b.length) / Math.max(a.length, b.length)) * 0.94
      : 0;
  return Math.max(0.55 * f1 + 0.25 * dice + 0.2 * edit, containment, 0.7 * dice + 0.3 * edit);
}

function singleArtistSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const wa = words(a);
  const wb = words(b);
  if (wa.length === 0 || wb.length === 0) return 0;
  const setA = new Set(wa);
  const setB = new Set(wb);
  let overlap = 0;
  for (const w of setA) {
    if (setB.has(w)) overlap++;
  }
  const recallA = overlap / setA.size;
  const recallB = overlap / setB.size;
  const f1 = recallA + recallB === 0 ? 0 : (2 * recallA * recallB) / (recallA + recallB);
  const edit = levenshteinSimilarity(wa.join(" "), wb.join(" "));
  return Math.max(f1, edit * 0.92);
}

function extractArtists(rawArtists: string[], rawTitle: string): string[] {
  const out = new Set<string>();
  for (const entry of rawArtists) {
    const parts = foldText(entry).split(FEAT_SPLIT_REGEX);
    for (const part of parts) {
      const cleaned = words(part).join(" ");
      if (cleaned) out.add(cleaned);
    }
  }
  const featMatch = foldText(rawTitle).match(/[(\[](?:feat|ft|featuring|with)\.?\s+([^)\]]+)[)\]]/);
  if (featMatch) {
    for (const part of featMatch[1].split(FEAT_SPLIT_REGEX)) {
      const cleaned = words(part).join(" ");
      if (cleaned) out.add(cleaned);
    }
  }
  return Array.from(out);
}

export function artistSimilarity(queryArtists: string[], candidateArtists: string[]): number {
  if (queryArtists.length === 0 || candidateArtists.length === 0) return 0;
  const leadQ = queryArtists[0];
  let bestLead = 0;
  for (const ca of candidateArtists) {
    const s = singleArtistSimilarity(leadQ, ca);
    if (s > bestLead) bestLead = s;
  }
  if (queryArtists.length === 1) return bestLead;

  let sumOthers = 0;
  const others = queryArtists.slice(1);
  for (const qa of others) {
    let best = 0;
    for (const ca of candidateArtists) {
      const s = singleArtistSimilarity(qa, ca);
      if (s > best) best = s;
    }
    sumOthers += best;
  }
  return Math.min(1, Math.max(0, 0.72 * bestLead + 0.28 * (sumOthers / others.length)));
}

export function durationScore(queryMs?: number, candidateMs?: number): number {
  if (!queryMs || !candidateMs || queryMs <= 0 || candidateMs <= 0) return 0.75;
  const diffS = Math.abs(queryMs - candidateMs) / 1000;
  if (diffS <= 2) return 1;
  if (diffS <= 5) return 0.85;
  if (diffS <= 10) return 0.55;
  if (diffS <= 20) return 0.25;
  return 0;
}

function albumBonus(queryAlbum?: string, candidateAlbum?: string): number {
  if (!queryAlbum || !candidateAlbum) return 0.5;
  const qa = coreTitle(queryAlbum);
  const ca = coreTitle(candidateAlbum);
  if (!qa || !ca) return 0.5;
  return titleSimilarity(qa, ca);
}

function countPatternMismatches(a: string, b: string, patterns: RegExp[]): number {
  let mismatches = 0;
  for (const pattern of patterns) {
    if (pattern.test(a) !== pattern.test(b)) mismatches++;
  }
  return mismatches;
}

export function scoreTrack(query: TrackMatchQuery, candidate: TrackMatchCandidate): number {
  const qRaw = foldText(query.title);
  const cRaw = foldText(candidate.title);
  const versionMismatch = countPatternMismatches(qRaw, cRaw, VERSION_PATTERNS);

  const qIsrc = query.isrc?.trim().toUpperCase();
  const cIsrc = candidate.isrc?.trim().toUpperCase();
  if (qIsrc && cIsrc && qIsrc === cIsrc) {
    return versionMismatch > 0 ? 0.65 : 1.0;
  }

  const qTitle = coreTitle(query.title);
  const cTitle = coreTitle(candidate.title);
  const title = titleSimilarity(qTitle, cTitle);
  if (title < 0.52) return 0;

  const queryArtists = extractArtists(query.artists, query.title);
  const candidateArtists = extractArtists([candidate.artist], candidate.title);
  const artist = artistSimilarity(queryArtists, candidateArtists);
  if (artist < 0.45) return 0;

  const duration = durationScore(query.durationMs, candidate.durationMs);
  const album = albumBonus(query.album, candidate.album);
  const editionMismatch = countPatternMismatches(qRaw, cRaw, EDITION_PATTERNS);

  const penalty = 0.24 * versionMismatch + 0.04 * editionMismatch;
  const base = 0.48 * title + 0.3 * artist + 0.18 * duration + 0.04 * album;
  return Math.min(1, Math.max(0, base - penalty));
}

export function rankTracks<T>(
  query: TrackMatchQuery,
  items: T[],
  mapCandidate: (item: T) => TrackMatchCandidate,
  minScore = 0.72,
): Array<{ item: T; score: number }> {
  const ranked: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    const score = scoreTrack(query, mapCandidate(item));
    if (score >= minScore) {
      ranked.push({ item, score });
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

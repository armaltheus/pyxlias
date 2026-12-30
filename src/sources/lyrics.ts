import { coreTitle, foldText, scoreTrack, titleSimilarity } from "../matcher";
import type { FetchLike, LyricsSourceMode, MochyLyricsResponse } from "../types";

export interface LyricsQuery {
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  isrc?: string;
}

export interface LastwaveWord {
  text?: string;
  start?: number;
  end?: number;
}

export interface LastwaveLine {
  start?: number;
  end?: number;
  text?: string;
  vocalist?: string;
  isBg?: boolean;
  words?: LastwaveWord[];
}

interface LastwaveTrackResponse {
  id?: number;
  title?: string;
  trackName?: string;
  artist?: string;
  artistName?: string;
  album?: string;
  durationMs?: number;
  duration?: number;
  isrc?: string;
  syncType?: string;
  instrumental?: boolean;
  lines?: LastwaveLine[];
  syncedLyrics?: string;
  plainLyrics?: string;
}

interface LastwaveSearchResponse {
  results?: Array<{
    id?: number;
    title?: string;
    artist?: string;
    album?: string;
    durationMs?: number;
    syncType?: string;
    isrc?: string;
  }>;
}

interface MegalobizSearchResponse {
  results?: Array<{
    id?: number;
    title?: string;
    artist?: string;
    duration?: number;
    lrc_url?: string;
  }>;
}

interface LyricsOvhResponse {
  lyrics?: string;
}

const LASTWAVE_BASE = "https://clashgram.org";
const MEGALOBIZ_BASE = "https://api.megalobiz.com";
const LYRICS_OVH_BASE = "https://api.lyrics.ovh";

const LASTWAVE_HEADERS = {
  "User-Agent": "Pxylias/1.2 (Mochy Music Module)",
  Accept: "application/json",
};

const MEGALOBIZ_HEADERS = {
  "User-Agent": "Pxylias/1.2",
  Accept: "application/json",
};

const VALID_ISRC_RE = /^[A-Z0-9]{12}$/;
const VALID_AGENT_RE = /^[a-zA-Z0-9_-]{1,16}$/;
const FEAT_SPLIT_RE = /\s*(?:,|&|\b(?:feat\.?|ft\.?|featuring|with|x)\b)\s*/i;
const ARTIST_SPLIT_RE = /\s*(?:,|&|\/|\b(?:feat\.?|ft\.?|featuring|with|x)\b)\s*/i;
const UNSPACED_SCRIPT_RE = /[\u3040-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\u0E00-\u0E7F]/;
const NO_SPACE_BEFORE_RE = /^[,.;:!?)\]}…]/;
const LRC_TIMESTAMP_RE = /\[\d{1,2}:\d{2}\.\d{2,3}\]/;
const LRC_META_ONLY_RE = /^\[(?:ti|ar|al|au|by|offset|re|ve|length|id):[^\]]*\]$/i;
const LRC_TAG_STRIP_RE = /(?:\[\d{1,2}:\d{2}\.\d{2,3}\]|<\d{1,2}:\d{2}\.\d{2,3}>|\{agent:[^}]+\}|\{bg\})/g;
const PAROLES_PREFIX_RE = /^paroles de la chanson\b[^\n]*\n+/i;
const YT_BRACKET_NOISE_RE =
  /\s*[(\[][^)\]]*\b(?:official(?:\s+(?:music\s+)?video|\s+audio|\s+lyric(?:s)?\s+video|\s+visuali[sz]er|\s+mv)?|music\s+video|lyric(?:s)?\s+video|lyrics?|audio|visuali[sz]er|mv|m\/v|hd|4k|hq|topic)\b[^)\]]*[)\]]/gi;
const YT_TRAILING_PIPE_RE = /\s*\|\s*.*$/;
const YT_TRAILING_DASH_NOISE_RE =
  /\s*-\s*(?:official(?:\s+(?:music\s+)?video|\s+audio|\s+lyric(?:s)?\s+video|\s+visuali[sz]er|\s+mv)?|music\s+video|lyric(?:s)?\s+video|visuali[sz]er|m\/v|mv)\s*$/i;
const YT_JP_MV_RE =
  /^(.+?)\s*[「『]([^」』]+)[」』]\s*(.*)$/;
const YT_MV_HINT_RE =
  /\b(?:official|music\s+video|lyric(?:s)?\s+video|m\/v|mv|audio|visuali[sz]er)\b/i;

function compactAlphaNum(raw: string): string {
  return foldText(raw).replace(/[\s\p{P}\p{S}]+/gu, "");
}

function cleanDesktopArtist(rawArtist: string): string {
  let artist = rawArtist.trim();
  artist = artist.replace(/\s*-\s*Topic$/i, "");
  artist = artist.replace(/\s+Official(?:\s+Channel)?$/i, "");
  artist = artist.replace(/^(.{3,})VEVO$/i, "$1");
  return artist.trim() || rawArtist.trim();
}

export function cleanDesktopLyricsQuery(query: LyricsQuery): LyricsQuery {
  const originalArtist = query.artist.trim();
  const originalTitle = query.title.trim();
  const artist = cleanDesktopArtist(originalArtist);

  if (!originalTitle) {
    return { ...query, artist, title: originalTitle };
  }

  let title = originalTitle;
  const artistParts = [artist, originalArtist]
    .flatMap((a) => a.split(ARTIST_SPLIT_RE))
    .map((p) => compactAlphaNum(p))
    .filter((p) => p.length >= 2);

  const jpMatch = title.match(YT_JP_MV_RE);
  if (jpMatch) {
    const prefixCompact = compactAlphaNum(jpMatch[1]);
    const inner = jpMatch[2].trim();
    const tail = jpMatch[3].trim();
    const prefixMatchesArtist =
      prefixCompact.length >= 2 &&
      artistParts.some((a) => a.includes(prefixCompact) || prefixCompact.includes(a));
    if (inner && (prefixMatchesArtist || YT_MV_HINT_RE.test(tail))) {
      title = inner;
    }
  }

  title = title.replace(YT_TRAILING_PIPE_RE, " ");
  title = title.replace(YT_BRACKET_NOISE_RE, " ");
  title = title.replace(YT_TRAILING_DASH_NOISE_RE, " ");

  const sepIdx = title.indexOf(" - ");
  if (sepIdx > 0) {
    const before = title.slice(0, sepIdx).trim();
    const after = title.slice(sepIdx + 3).trim();
    const beforeCompact = compactAlphaNum(before);
    const isArtistPrefix =
      beforeCompact.length >= 2 &&
      artistParts.some((a) => a.includes(beforeCompact) || beforeCompact.includes(a));
    if (isArtistPrefix && after.length > 0) {
      title = after;
    }
  }

  title = title.replace(/\s{2,}/g, " ").trim();
  return {
    ...query,
    artist,
    title: title || originalTitle,
  };
}

const SYNC_RANK: Record<"word" | "line" | "plain", number> = {
  word: 3,
  line: 2,
  plain: 1,
};

export function formatLrcTimestamp(ms: number): string {
  const clamped = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalCs = Math.round(clamped / 10);
  const mm = Math.floor(totalCs / 6000);
  const ss = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function sanitizeWordText(raw: string): string {
  return raw.replace(/[<>]/g, "").replace(/\r?\n/g, " ");
}

function renderWordTokens(lineText: string, words: LastwaveWord[], lineEnd?: number): string | null {
  const valid = words
    .filter(
      (w): w is { text: string; start: number; end?: number } =>
        typeof w.start === "number" &&
        Number.isFinite(w.start) &&
        typeof w.text === "string" &&
        sanitizeWordText(w.text).trim().length > 0,
    )
    .map((w) => ({
      start: w.start,
      end: typeof w.end === "number" && Number.isFinite(w.end) ? w.end : undefined,
      text: sanitizeWordText(w.text),
    }));

  if (valid.length === 0) return null;

  const last = valid[valid.length - 1];
  const validLastEnd =
    last.end !== undefined && last.end > last.start && last.end <= last.start + 15_000
      ? last.end
      : typeof lineEnd === "number" &&
          Number.isFinite(lineEnd) &&
          lineEnd > last.start &&
          lineEnd <= last.start + 15_000
        ? lineEnd
        : undefined;
  const closingStamp = validLastEnd !== undefined ? `<${formatLrcTimestamp(validLastEnd)}>` : "";

  const hasEdgeSpace = valid.some(
    (w) => /^\s/.test(w.text) || /\s$/.test(w.text),
  );

  if (hasEdgeSpace) {
    const parts: string[] = [];
    for (let i = 0; i < valid.length; i++) {
      let piece = valid[i].text;
      if (i === 0) piece = piece.replace(/^\s+/, "");
      if (i === valid.length - 1) piece = piece.replace(/\s+$/, "");
      parts.push(`<${formatLrcTimestamp(valid[i].start)}>${piece}`);
    }
    return parts.join("") + closingStamp;
  }

  const spans: Array<{ start: number; end: number } | null> = [];
  let cursor = 0;
  for (const w of valid) {
    const token = w.text.trim();
    const found = lineText.indexOf(token, cursor);
    if (found >= 0) {
      spans.push({ start: found, end: found + token.length });
      cursor = found + token.length;
    } else {
      spans.push(null);
    }
  }

  const parts: string[] = [];
  for (let i = 0; i < valid.length; i++) {
    const token = valid[i].text.trim();
    let suffix = "";
    if (i < valid.length - 1) {
      const nextToken = valid[i + 1].text.trim();
      const curSpan = spans[i];
      const nextSpan = spans[i + 1];
      if (curSpan && nextSpan && curSpan.end <= nextSpan.start) {
        if (/\s/.test(lineText.slice(curSpan.end, nextSpan.start))) {
          suffix = " ";
        }
      } else if (
        !UNSPACED_SCRIPT_RE.test(token) &&
        !UNSPACED_SCRIPT_RE.test(nextToken) &&
        !NO_SPACE_BEFORE_RE.test(nextToken)
      ) {
        suffix = " ";
      }
    }
    parts.push(`<${formatLrcTimestamp(valid[i].start)}>${token}${suffix}`);
  }
  return parts.join("") + closingStamp;
}

export function formatLastwaveLinesToLrc(
  lines: LastwaveLine[],
): { syncedLyrics: string; plainLyrics: string; hasWordSync: boolean } | null {
  const syncedLines: string[] = [];
  const plainLines: string[] = [];
  let hasWordSync = false;

  for (const line of lines) {
    if (typeof line.start !== "number" || !Number.isFinite(line.start)) continue;
    const rawText = typeof line.text === "string" ? line.text.trim() : "";
    if (!rawText) continue;

    let prefix = `[${formatLrcTimestamp(line.start)}]`;
    if (typeof line.vocalist === "string" && VALID_AGENT_RE.test(line.vocalist.trim())) {
      prefix += `{agent:${line.vocalist.trim()}}`;
    }
    if (line.isBg === true) {
      prefix += "{bg}";
    }

    const wordBody = Array.isArray(line.words) && line.words.length > 0
      ? renderWordTokens(rawText, line.words, line.end)
      : null;

    if (wordBody) {
      hasWordSync = true;
      syncedLines.push(`${prefix}${wordBody}`);
    } else {
      syncedLines.push(`${prefix}${rawText}`);
    }
    plainLines.push(rawText);
  }

  if (syncedLines.length === 0) return null;
  return {
    syncedLyrics: syncedLines.join("\n"),
    plainLyrics: plainLines.join("\n"),
    hasWordSync,
  };
}

function extractLeadArtist(artist: string): string {
  const trimmed = artist.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(FEAT_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
  return parts[0] || trimmed;
}

function isDurationCompatible(expectedSec?: number, actualMs?: number, maxDiffS = 18): boolean {
  if (!expectedSec || expectedSec <= 0) return true;
  if (!actualMs || actualMs <= 0) return true;
  return Math.abs(actualMs / 1000 - expectedSec) <= maxDiffS;
}

function isBetterResult(
  candidate: MochyLyricsResponse,
  current: MochyLyricsResponse | null,
): boolean {
  if (!current) return true;
  const candRank = SYNC_RANK[candidate.syncType ?? "plain"];
  const curRank = SYNC_RANK[current.syncType ?? "plain"];
  return candRank > curRank;
}

function normalizeIsrc(raw?: string): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return VALID_ISRC_RE.test(clean) ? clean : undefined;
}

function parseLastwavePayload(
  data: unknown,
  expected: LyricsQuery,
  isExactIsrc: boolean,
): { result: MochyLyricsResponse; durationMs?: number } | null {
  if (!data || typeof data !== "object") return null;
  const rec = data as LastwaveTrackResponse;

  const actualTitle = (rec.title || rec.trackName || "").trim();
  if (!isExactIsrc && expected.title && actualTitle) {
    const sim = titleSimilarity(coreTitle(expected.title), coreTitle(actualTitle));
    if (sim < 0.5) return null;
  }

  const durationMs =
    typeof rec.durationMs === "number" && rec.durationMs > 0
      ? rec.durationMs
      : typeof rec.duration === "number" && rec.duration > 0
        ? rec.duration * 1000
        : undefined;

  if (Array.isArray(rec.lines) && rec.lines.length > 0) {
    const formatted = formatLastwaveLinesToLrc(rec.lines);
    if (formatted) {
      return {
        result: {
          syncedLyrics: formatted.syncedLyrics,
          plainLyrics: formatted.plainLyrics,
          source: "lastwave",
          syncType: formatted.hasWordSync ? "word" : "line",
        },
        durationMs,
      };
    }
  }

  if (rec.instrumental === true) return null;

  const synced = typeof rec.syncedLyrics === "string" ? rec.syncedLyrics.trim() : "";
  const plain = typeof rec.plainLyrics === "string" ? rec.plainLyrics.trim() : "";

  if (synced && LRC_TIMESTAMP_RE.test(synced)) {
    const isWord = /<\d{1,2}:\d{2}\.\d{2,3}>/.test(synced);
    return {
      result: {
        syncedLyrics: synced,
        plainLyrics: plain || stripLrcToPlain(synced),
        source: "lastwave",
        syncType: isWord ? "word" : "line",
      },
      durationMs,
    };
  }

  if (plain) {
    return {
      result: {
        plainLyrics: plain,
        source: "lastwave",
        syncType: "plain",
      },
      durationMs,
    };
  }

  return null;
}

function stripLrcToPlain(lrc: string): string {
  return lrc
    .split("\n")
    .map((line) => line.replace(LRC_TAG_STRIP_RE, "").trim())
    .filter(Boolean)
    .join("\n");
}

function cleanMegalobizLrc(raw: string): { syncedLyrics: string; plainLyrics: string } | null {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !LRC_META_ONLY_RE.test(l));

  const timestampCount = lines.filter((l) => LRC_TIMESTAMP_RE.test(l)).length;
  if (timestampCount < 2) return null;

  const syncedLyrics = lines.join("\n");
  const plainLyrics = stripLrcToPlain(syncedLyrics);
  if (!plainLyrics) return null;
  return { syncedLyrics, plainLyrics };
}

function cleanLyricsOvhText(raw: string): string | null {
  const cleaned = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(PAROLES_PREFIX_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.length >= 20 ? cleaned : null;
}

function isSafeMegalobizLrcUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === MEGALOBIZ_BASE;
  } catch {
    return false;
  }
}

export class LyricsClient {
  private readonly fetchFn: FetchLike;

  constructor(fetchFn?: FetchLike) {
    this.fetchFn = fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  async getLyrics(
    query: LyricsQuery,
    mode: LyricsSourceMode = "auto",
  ): Promise<MochyLyricsResponse | null> {
    if (!query.title.trim() && !normalizeIsrc(query.isrc)) {
      return null;
    }

    const cleaned = cleanDesktopLyricsQuery(query);
    const primary = await this.lookup(cleaned, mode);
    if (primary && (primary.syncType === "word" || primary.syncType === "line")) {
      return primary;
    }

    const queryChanged =
      cleaned.title !== query.title.trim() || cleaned.artist !== query.artist.trim();
    if (!queryChanged) {
      return primary;
    }

    if (mode === "auto" || !primary) {
      const fallback = await this.lookup(query, mode);
      if (fallback && isBetterResult(fallback, primary)) {
        return fallback;
      }
    }

    return primary;
  }

  private async lookup(
    query: LyricsQuery,
    mode: LyricsSourceMode,
  ): Promise<MochyLyricsResponse | null> {
    if (mode === "lastwave") return this.fetchLastwave(query);
    if (mode === "megalobiz") return this.fetchMegalobiz(query);
    if (mode === "lyricsovh") return this.fetchLyricsOvh(query);

    const lastwave = await this.fetchLastwave(query);
    if (lastwave && (lastwave.syncType === "word" || lastwave.syncType === "line")) {
      return lastwave;
    }

    const megalobiz = await this.fetchMegalobiz(query);
    if (megalobiz) return megalobiz;

    if (lastwave) return lastwave;

    return this.fetchLyricsOvh(query);
  }

  private async fetchJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown | null> {
    try {
      const res = await this.fetchFn(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  private async fetchLastwave(query: LyricsQuery): Promise<MochyLyricsResponse | null> {
    let best: MochyLyricsResponse | null = null;
    const consider = (parsed: { result: MochyLyricsResponse; durationMs?: number } | null): boolean => {
      if (!parsed) return false;
      if (!isDurationCompatible(query.durationSec, parsed.durationMs, 18)) return false;
      if (isBetterResult(parsed.result, best)) {
        best = parsed.result;
      }
      return parsed.result.syncType === "word";
    };

    const isrc = normalizeIsrc(query.isrc);
    if (isrc) {
      const data = await this.fetchJson(
        `${LASTWAVE_BASE}/v1/isrc/${encodeURIComponent(isrc)}`,
        LASTWAVE_HEADERS,
        5500,
      );
      if (consider(parseLastwavePayload(data, query, true))) {
        return best;
      }
    }

    const leadArtist = extractLeadArtist(query.artist);
    if (query.title.trim() && query.artist.trim()) {
      const tryDirect = async (artist: string): Promise<boolean> => {
        const params = new URLSearchParams({
          title: query.title.trim(),
          artist,
        });
        if (query.album?.trim()) params.set("album", query.album.trim());
        if (query.durationSec && query.durationSec > 0) {
          params.set("duration", String(Math.round(query.durationSec)));
        }
        const data = await this.fetchJson(
          `${LASTWAVE_BASE}/v1/lyrics?${params.toString()}`,
          LASTWAVE_HEADERS,
          5500,
        );
        return consider(parseLastwavePayload(data, query, false));
      };

      if (await tryDirect(query.artist.trim())) return best;
      if (leadArtist && leadArtist !== query.artist.trim()) {
        if (await tryDirect(leadArtist)) return best;
      }
    }

    const currentBest = best as MochyLyricsResponse | null;
    if (!currentBest || currentBest.syncType === "plain") {
      const searchQ = [leadArtist, query.title.trim()].filter(Boolean).join(" ");
      if (searchQ) {
        const searchData = (await this.fetchJson(
          `${LASTWAVE_BASE}/v1/search?q=${encodeURIComponent(searchQ)}&limit=10`,
          LASTWAVE_HEADERS,
          5500,
        )) as LastwaveSearchResponse | null;

        const items = Array.isArray(searchData?.results) ? searchData.results : [];
        const matchQuery = {
          title: query.title,
          artists: leadArtist ? [leadArtist] : query.artist ? [query.artist] : [],
          album: query.album,
          durationMs: query.durationSec && query.durationSec > 0 ? query.durationSec * 1000 : undefined,
          isrc,
        };

        const ranked = items
          .map((item) => {
            if (!item || typeof item.title !== "string" || typeof item.artist !== "string") {
              return null;
            }
            const baseScore = scoreTrack(matchQuery, {
              title: item.title,
              artist: item.artist,
              album: item.album,
              durationMs: item.durationMs,
              isrc: item.isrc,
            });
            if (baseScore < 0.7) return null;
            const bonus = item.syncType === "word" ? 0.08 : item.syncType === "line" ? 0.04 : 0;
            return { item, score: baseScore + bonus };
          })
          .filter((entry): entry is { item: NonNullable<LastwaveSearchResponse["results"]>[number]; score: number } => entry !== null)
          .sort((a, b) => b.score - a.score);

        const top = ranked[0]?.item;
        if (top) {
          let hitData: unknown = null;
          const hitIsrc = normalizeIsrc(top.isrc);
          if (hitIsrc) {
            hitData = await this.fetchJson(
              `${LASTWAVE_BASE}/v1/isrc/${encodeURIComponent(hitIsrc)}`,
              LASTWAVE_HEADERS,
              5500,
            );
            consider(parseLastwavePayload(hitData, query, true));
          } else if (top.title && top.artist) {
            const params = new URLSearchParams({ title: top.title, artist: top.artist });
            if (top.durationMs && top.durationMs > 0) {
              params.set("duration", String(Math.round(top.durationMs / 1000)));
            }
            hitData = await this.fetchJson(
              `${LASTWAVE_BASE}/v1/lyrics?${params.toString()}`,
              LASTWAVE_HEADERS,
              5500,
            );
            consider(parseLastwavePayload(hitData, query, false));
          }

          if ((!hitData || !best) && typeof top.id === "number" && top.id > 0) {
            const fallbackData = await this.fetchJson(
              `${LASTWAVE_BASE}/api/get/${top.id}`,
              LASTWAVE_HEADERS,
              5500,
            );
            consider(parseLastwavePayload(fallbackData, query, false));
          }
        }
      }
    }

    return best;
  }

  private async fetchMegalobiz(query: LyricsQuery): Promise<MochyLyricsResponse | null> {
    if (!query.title.trim()) return null;
    const leadArtist = extractLeadArtist(query.artist);
    const searchQ = [leadArtist, query.title.trim()].filter(Boolean).join(" ");
    const data = (await this.fetchJson(
      `${MEGALOBIZ_BASE}/api/public/v1/search?q=${encodeURIComponent(searchQ)}&limit=10`,
      MEGALOBIZ_HEADERS,
      5500,
    )) as MegalobizSearchResponse | null;

    const results = Array.isArray(data?.results) ? data.results : [];
    const matchQuery = {
      title: query.title,
      artists: leadArtist ? [leadArtist] : query.artist ? [query.artist] : [],
      album: query.album,
      durationMs: query.durationSec && query.durationSec > 0 ? query.durationSec * 1000 : undefined,
      isrc: normalizeIsrc(query.isrc),
    };

    const ranked = results
      .map((item) => {
        if (!item || typeof item.title !== "string" || typeof item.lrc_url !== "string") {
          return null;
        }
        if (!isSafeMegalobizLrcUrl(item.lrc_url)) return null;
        const durationMs =
          typeof item.duration === "number" && item.duration > 0
            ? Math.round(item.duration * 1000)
            : undefined;
        if (!isDurationCompatible(query.durationSec, durationMs, 15)) return null;

        let score = 0;
        const artist = typeof item.artist === "string" ? item.artist.trim() : "";
        if (artist) {
          score = scoreTrack(matchQuery, { title: item.title, artist, durationMs });
        } else {
          const sepIdx = item.title.indexOf(" - ");
          if (sepIdx > 0) {
            const left = item.title.slice(0, sepIdx).trim();
            const right = item.title.slice(sepIdx + 3).trim();
            const s1 = scoreTrack(matchQuery, { artist: left, title: right, durationMs });
            const s2 = scoreTrack(matchQuery, { artist: right, title: left, durationMs });
            score = Math.max(s1, s2);
          } else {
            score = scoreTrack(matchQuery, { title: item.title, artist: "", durationMs });
          }
        }

        if (score < 0.72) return null;
        return { item, score };
      })
      .filter((entry): entry is { item: NonNullable<MegalobizSearchResponse["results"]>[number]; score: number } => entry !== null)
      .sort((a, b) => b.score - a.score);

    const best = ranked[0]?.item;
    if (!best?.lrc_url) return null;

    try {
      const res = await this.fetchFn(best.lrc_url, {
        headers: { "User-Agent": "Pxylias/1.2", Accept: "text/plain" },
        signal: AbortSignal.timeout(5500),
      });
      if (!res.ok) return null;
      const text = await res.text();
      const cleaned = cleanMegalobizLrc(text);
      if (!cleaned) return null;
      return {
        syncedLyrics: cleaned.syncedLyrics,
        plainLyrics: cleaned.plainLyrics,
        source: "megalobiz",
        syncType: "line",
      };
    } catch {
      return null;
    }
  }

  private async fetchLyricsOvh(query: LyricsQuery): Promise<MochyLyricsResponse | null> {
    const leadArtist = extractLeadArtist(query.artist);
    const title = query.title.trim();
    if (!leadArtist || !title) return null;

    const tryFetch = async (t: string): Promise<string | null> => {
      const url = `${LYRICS_OVH_BASE}/v1/${encodeURIComponent(leadArtist)}/${encodeURIComponent(t)}`;
      const data = (await this.fetchJson(url, { "User-Agent": "Pxylias/1.2", Accept: "application/json" }, 5000)) as LyricsOvhResponse | null;
      if (!data || typeof data.lyrics !== "string") return null;
      return cleanLyricsOvhText(data.lyrics);
    };

    let plain = await tryFetch(title);
    if (!plain) {
      const core = coreTitle(title);
      if (core && foldText(core) !== foldText(title)) {
        plain = await tryFetch(core);
      }
    }

    if (!plain) return null;
    return {
      plainLyrics: plain,
      source: "lyrics.ovh",
      syncType: "plain",
    };
  }
}

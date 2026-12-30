import { describe, expect, test } from "bun:test";
import {
  LyricsClient,
  cleanDesktopLyricsQuery,
  formatLastwaveLinesToLrc,
  formatLrcTimestamp,
} from "../src/sources/lyrics";

describe("lyrics formatting", () => {
  test("formatLrcTimestamp clamps negative values and carries centiseconds cleanly", () => {
    expect(formatLrcTimestamp(-500)).toBe("00:00.00");
    expect(formatLrcTimestamp(0)).toBe("00:00.00");
    expect(formatLrcTimestamp(12345)).toBe("00:12.35");
    expect(formatLrcTimestamp(59996)).toBe("01:00.00");
    expect(formatLrcTimestamp(233104)).toBe("03:53.10");
  });

  test("formatLastwaveLinesToLrc preserves English ISRC spacing, Vietnamese spaces, Japanese syllables, and agent/bg order", () => {
    const out = formatLastwaveLinesToLrc([
      {
        start: 27173,
        text: "I've been tryna call",
        vocalist: "v1",
        isBg: true,
        words: [
          { start: 27173, text: "I've" },
          { start: 27407, text: "been" },
          { start: 27510, text: "tryna" },
          { start: 27899, text: "call" },
        ],
      },
      {
        start: 30370,
        text: "Hình như trong lòng",
        words: [
          { start: 30370, text: "Hình " },
          { start: 30592, text: "như " },
          { start: 30772, text: "trong " },
          { start: 31052, text: "lòng" },
        ],
      },
      {
        start: 273,
        text: "無敵の笑顔",
        words: [
          { start: 273, text: "無敵" },
          { start: 1122, text: "の" },
          { start: 1301, text: "笑" },
          { start: 1493, text: "顔" },
        ],
      },
    ]);

    expect(out).not.toBeNull();
    expect(out!.hasWordSync).toBe(true);
    const lines = out!.syncedLyrics.split("\n");
    expect(lines[0]).toBe(
      "[00:27.17]{agent:v1}{bg}<00:27.17>I've <00:27.41>been <00:27.51>tryna <00:27.90>call",
    );
    expect(lines[1]).toBe(
      "[00:30.37]<00:30.37>Hình <00:30.59>như <00:30.77>trong <00:31.05>lòng",
    );
    expect(lines[2]).toBe(
      "[00:00.27]<00:00.27>無敵<00:01.12>の<00:01.30>笑<00:01.49>顔",
    );
  });

  test("appends closing word-end timestamp when word end or line end is present", () => {
    const out = formatLastwaveLinesToLrc([
      {
        start: 27173,
        end: 28516,
        text: "I've been tryna call",
        words: [
          { start: 27173, end: 27407, text: "I've" },
          { start: 27407, end: 27510, text: "been" },
          { start: 27510, end: 27899, text: "tryna" },
          { start: 27899, end: 28516, text: "call" },
        ],
      },
      {
        start: 29988,
        end: 32075,
        text: "On my own",
        words: [
          { start: 29988, text: "On " },
          { start: 30200, text: "my " },
          { start: 30500, text: "own" },
        ],
      },
    ]);
    const lines = out!.syncedLyrics.split("\n");
    expect(lines[0]).toBe(
      "[00:27.17]<00:27.17>I've <00:27.41>been <00:27.51>tryna <00:27.90>call<00:28.52>",
    );
    expect(lines[1]).toBe(
      "[00:29.99]<00:29.99>On <00:30.20>my <00:30.50>own<00:32.08>",
    );
  });

  test("cleanDesktopLyricsQuery strips YouTube Music clutter", () => {
    expect(
      cleanDesktopLyricsQuery({
        title: "The Weeknd - Blinding Lights (Official Audio)",
        artist: "The Weeknd - Topic",
      }),
    ).toEqual({
      title: "Blinding Lights",
      artist: "The Weeknd",
    });

    expect(
      cleanDesktopLyricsQuery({
        title: "Sơn Tùng M-TP - Lạc Trôi (Official Music Video)",
        artist: "Sơn Tùng M-TP Official",
      }),
    ).toEqual({
      title: "Lạc Trôi",
      artist: "Sơn Tùng M-TP",
    });

    expect(
      cleanDesktopLyricsQuery({
        title: "Coldplay - Yellow (Official Video)",
        artist: "ColdplayVEVO",
      }),
    ).toEqual({
      title: "Yellow",
      artist: "Coldplay",
    });

    expect(
      cleanDesktopLyricsQuery({
        title: "YOASOBI「アイドル」Official Music Video",
        artist: "Ayase / YOASOBI",
      }),
    ).toEqual({
      title: "アイドル",
      artist: "Ayase / YOASOBI",
    });
  });
});

describe("LyricsClient provider orchestration", () => {
  test("returns immediately on compatible ISRC word-synced hit", async () => {
    const called: string[] = [];
    const client = new LyricsClient(async (input) => {
      const url = String(input);
      called.push(url);
      if (url.includes("/v1/isrc/USUG11904206")) {
        return Response.json({
          title: "Blinding Lights",
          artist: "The Weeknd",
          durationMs: 200000,
          lines: [
            {
              start: 13000,
              text: "Yeah",
              words: [{ start: 13000, text: "Yeah" }],
            },
          ],
        });
      }
      return new Response("", { status: 404 });
    });

    const res = await client.getLyrics({
      title: "Blinding Lights",
      artist: "The Weeknd",
      durationSec: 200,
      isrc: "USUG11904206",
    });

    expect(res?.source).toBe("lastwave");
    expect(res?.syncType).toBe("word");
    expect(res?.syncedLyrics).toBe("[00:13.00]<00:13.00>Yeah");
    expect(called).toHaveLength(1);
  });

  test("falls through duration-mismatched direct hit to /v1/search", async () => {
    const client = new LyricsClient(async (input) => {
      const url = String(input);
      if (url.includes("/v1/lyrics?title=Ditto&artist=NewJeans&duration=185")) {
        return Response.json({
          title: "Ditto",
          artist: "NewJeans",
          durationMs: 103000, // wrong snippet
          lines: [{ start: 2000, text: "short snippet", words: [{ start: 2000, text: "short snippet" }] }],
        });
      }
      if (url.includes("/v1/search?")) {
        return Response.json({
          results: [
            {
              id: 1207513,
              title: "Ditto",
              artist: "NewJeans",
              durationMs: 186000,
              syncType: "word",
              isrc: "USA2P2254487",
            },
          ],
        });
      }
      if (url.includes("/v1/isrc/USA2P2254487")) {
        return Response.json({
          title: "Ditto",
          artist: "NewJeans",
          durationMs: 186000,
          lines: [{ start: 2290, text: "우-우", words: [{ start: 2290, text: "우-우" }] }],
        });
      }
      return new Response("", { status: 404 });
    });

    const res = await client.getLyrics({
      title: "Ditto",
      artist: "NewJeans",
      durationSec: 185,
    });
    expect(res?.source).toBe("lastwave");
    expect(res?.syncType).toBe("word");
    expect(res?.syncedLyrics).toContain("우-우");
  });

  test("falls back to Megalobiz splitting Artist - Title and blocks untrusted lrc_url origin", async () => {
    const client = new LyricsClient(async (input) => {
      const url = String(input);
      if (url.includes("clashgram.org")) return new Response("", { status: 404 });
      if (url.includes("api.megalobiz.com/api/public/v1/search")) {
        return Response.json({
          results: [
            {
              id: 1,
              title: "The Weeknd - Blinding Lights",
              artist: "",
              duration: 200,
              lrc_url: "https://evil.example/steal.lrc",
            },
            {
              id: 45425,
              title: "The Weeknd - Blinding Lights",
              artist: "",
              duration: 203.28,
              lrc_url: "https://api.megalobiz.com/api/public/v1/lrc/45425?format=lrc",
            },
          ],
        });
      }
      if (url === "https://api.megalobiz.com/api/public/v1/lrc/45425?format=lrc") {
        return new Response(
          "[length:03:23.28]\r\n[re:Megalobiz]\r\n[00:14.32]Yeah\r\n[00:27.87]I've been tryna call\r\n",
          { status: 200 },
        );
      }
      if (url.includes("evil.example")) {
        throw new Error("Should never fetch untrusted Megalobiz origin");
      }
      return new Response("", { status: 404 });
    });

    const res = await client.getLyrics({
      title: "Blinding Lights",
      artist: "The Weeknd",
      durationSec: 200,
    });
    expect(res?.source).toBe("megalobiz");
    expect(res?.syncType).toBe("line");
    expect(res?.syncedLyrics).toBe("[00:14.32]Yeah\n[00:27.87]I've been tryna call");
    expect(res?.plainLyrics).toBe("Yeah\nI've been tryna call");
  });

  test("upgrades Lastwave plain text with Megalobiz synced LRC", async () => {
    const client = new LyricsClient(async (input) => {
      const url = String(input);
      if (url.includes("clashgram.org/v1/lyrics")) {
        return Response.json({
          title: "Test Song",
          artist: "Artist A",
          durationMs: 180000,
          plainLyrics: "Line one\nLine two\nLine three here",
        });
      }
      if (url.includes("api.megalobiz.com/api/public/v1/search")) {
        return Response.json({
          results: [
            {
              id: 77,
              title: "Test Song",
              artist: "Artist A",
              duration: 181,
              lrc_url: "https://api.megalobiz.com/api/public/v1/lrc/77?format=lrc",
            },
          ],
        });
      }
      if (url.includes("/lrc/77")) {
        return new Response("[00:05.00]Line one\n[00:10.00]Line two\n", { status: 200 });
      }
      return new Response("", { status: 404 });
    });

    const res = await client.getLyrics({
      title: "Test Song",
      artist: "Artist A",
      durationSec: 180,
    });
    expect(res?.source).toBe("megalobiz");
    expect(res?.syncType).toBe("line");
  });

  test("falls back to Lyrics.ovh and strips French Paroles prefix", async () => {
    const client = new LyricsClient(async (input) => {
      const url = String(input);
      if (url.includes("api.lyrics.ovh/v1/The%20Weeknd/Blinding%20Lights")) {
        return Response.json({
          lyrics: "Paroles de la chanson Blinding Lights par The Weeknd\r\n\r\nYeah\r\nI've been tryna call for a long time\r\n\r\n\r\nI'm going through withdrawals",
        });
      }
      return new Response("", { status: 404 });
    });

    const res = await client.getLyrics({
      title: "Blinding Lights",
      artist: "The Weeknd",
      durationSec: 200,
    });
    expect(res?.source).toBe("lyrics.ovh");
    expect(res?.syncType).toBe("plain");
    expect(res?.plainLyrics).toStartWith("Yeah\n");
    expect(res?.plainLyrics).not.toContain("Paroles de la chanson");
  });

  test("respects explicit lyricsSource overrides and returns null when all miss", async () => {
    const seen: string[] = [];
    const client = new LyricsClient(async (input) => {
      seen.push(String(input));
      return new Response("", { status: 404 });
    });

    expect(
      await client.getLyrics(
        { title: "Missing", artist: "Nobody" },
        "lyricsovh",
      ),
    ).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("api.lyrics.ovh");

    expect(
      await client.getLyrics({ title: "Missing", artist: "Nobody" }, "auto"),
    ).toBeNull();
  });
});

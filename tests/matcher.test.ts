import { describe, expect, test } from "bun:test";
import { coreTitle, durationScore, foldText, rankTracks, scoreTrack } from "../src/matcher";

describe("matcher", () => {
  test("exact ISRC match returns 1.0 unless version mismatches", () => {
    const query = {
      title: "Eastside",
      artists: ["benny blanco", "Halsey", "Khalid"],
      durationMs: 173_000,
      isrc: "USUM71809132",
    };

    expect(
      scoreTrack(query, {
        title: "Eastside (with Halsey & Khalid)",
        artist: "benny blanco, Halsey, Khalid",
        durationMs: 173_799,
        isrc: "usum71809132",
      }),
    ).toBe(1.0);

    expect(
      scoreTrack(query, {
        title: "Eastside (Acoustic)",
        artist: "benny blanco, Halsey, Khalid",
        durationMs: 173_000,
        isrc: "USUM71809132",
      }),
    ).toBe(0.65);
  });

  test("penalizes remix, live, and acoustic versions against studio query", () => {
    const query = {
      title: "Blinding Lights",
      artists: ["The Weeknd"],
      album: "After Hours",
      durationMs: 200_000,
    };

    const candidates = [
      { title: "Blinding Lights (Live)", artist: "The Weeknd", durationMs: 200_000 },
      { title: "Blinding Lights (Acoustic)", artist: "The Weeknd", durationMs: 200_000 },
      { title: "Blinding Lights (Remix)", artist: "The Weeknd", durationMs: 200_000 },
      { title: "Blinding Lights", artist: "The Weeknd", album: "After Hours", durationMs: 200_040 },
    ];

    const ranked = rankTracks(query, candidates, (c) => c);
    expect(ranked.length).toBe(1);
    expect(ranked[0].item.title).toBe("Blinding Lights");
    expect(ranked[0].score).toBeGreaterThan(0.95);
  });

  test("folds Vietnamese diacritics and stroke d cleanly", () => {
    expect(foldText("Đừng Làm Trái Tim Anh Đau")).toBe("dung lam trai tim anh dau");
    expect(coreTitle("Lạc Trôi (Official Music Video)")).toBe("lac troi");

    const score = scoreTrack(
      { title: "Đừng Làm Trái Tim Anh Đau", artists: ["Sơn Tùng M-TP"], durationMs: 279_000 },
      { title: "Dung Lam Trai Tim Anh Dau", artist: "Son Tung M-TP", durationMs: 279_400 },
    );
    expect(score).toBeGreaterThan(0.9);
  });

  test("preserves Japanese and Korean scripts", () => {
    const jpScore = scoreTrack(
      { title: "夜に駆ける", artists: ["YOASOBI"], durationMs: 261_000 },
      { title: "夜に駆ける", artist: "YOASOBI", durationMs: 261_100 },
    );
    expect(jpScore).toBeGreaterThan(0.95);

    const krScore = scoreTrack(
      { title: "사랑인가 봐", artists: ["멜로망스"], durationMs: 185_000 },
      { title: "사랑인가 봐", artist: "멜로망스", durationMs: 185_500 },
    );
    expect(krScore).toBeGreaterThan(0.95);
  });

  test("scores duration tolerances correctly", () => {
    expect(durationScore(180_000, 181_500)).toBe(1);
    expect(durationScore(180_000, 184_500)).toBe(0.85);
    expect(durationScore(180_000, 188_000)).toBe(0.55);
    expect(durationScore(180_000, 210_000)).toBe(0);
  });
});

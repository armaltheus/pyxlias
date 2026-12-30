import { describe, expect, test } from "bun:test";
import { SpotifyClient } from "../src/sources/spotify";
import type { Env } from "../src/types";

const ENV: Env = {
  SPOTIFY_CLIENT_ID: "cid",
  SPOTIFY_CLIENT_SECRET: "csecret",
};

function encodeBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

describe("SpotifyClient", () => {
  test("parses Spotify URLs and URIs", () => {
    const client = new SpotifyClient();
    expect(client.parseSpotifyUrl("https://open.spotify.com/intl-vi/track/0d2iYfpKoM0QCKvcLCkBao?si=abc")).toEqual({
      kind: "track",
      id: "0d2iYfpKoM0QCKvcLCkBao",
    });
    expect(client.parseSpotifyUrl("https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy")).toEqual({
      kind: "album",
      id: "4aawyAB9vmqN3uQ7FjRGTy",
    });
    expect(client.parseSpotifyUrl("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")).toEqual({
      kind: "playlist",
      id: "37i9dQZF1DXcBWIGoYBM5M",
    });
    expect(client.parseSpotifyUrl("just a song query")).toBeNull();
  });

  test("caches OAuth token and handles search, album, artist, and metadata", async () => {
    let tokenCalls = 0;
    const mockFetch = async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        tokenCalls++;
        return Response.json({ access_token: "tok-123", expires_in: 3600 });
      }
      if (url.includes("/v1/search?q=isrc%3AUSUM71809132")) {
        return Response.json({
          tracks: {
            items: [
              {
                id: "0d2iYfpKoM0QCKvcLCkBao",
                name: "Eastside",
                type: "track",
                duration_ms: 173_799,
                explicit: false,
                artists: [{ id: "art1", name: "benny blanco" }],
                album: {
                  id: "alb1",
                  name: "FRIENDS KEEP SECRETS",
                  images: [
                    { url: "https://i.scdn.co/image/small", width: 64 },
                    { url: "https://i.scdn.co/image/large", width: 640 },
                  ],
                },
                external_ids: { isrc: "USUM71809132" },
              },
            ],
          },
        });
      }
      if (url.includes("/v1/search?")) {
        return Response.json({
          tracks: {
            items: [
              {
                id: "0d2iYfpKoM0QCKvcLCkBao",
                name: "Eastside",
                type: "track",
                duration_ms: 173_799,
                explicit: false,
                artists: [{ id: "art1", name: "benny blanco" }, { id: "art2", name: "Halsey" }],
                album: {
                  id: "alb1",
                  name: "FRIENDS KEEP SECRETS",
                  images: [{ url: "https://i.scdn.co/image/large", width: 640 }],
                },
                external_ids: { isrc: "USUM71809132" },
              },
              { id: "ep1", name: "Podcast Ep", type: "episode", duration_ms: 100_000 },
            ],
          },
        });
      }
      if (url.includes("/v1/albums/alb1")) {
        return Response.json({
          id: "alb1",
          name: "FRIENDS KEEP SECRETS",
          release_date: "2018-12-07",
          label: "Friends Keep Secrets/Interscope",
          images: [{ url: "https://i.scdn.co/image/album640", width: 640 }],
          tracks: {
            items: [{ id: "t1", name: "Eastside", duration_ms: 173_799, artists: [{ name: "benny blanco" }] }],
            next: null,
          },
        });
      }
      if (url.includes("/v1/artists/art1/top-tracks")) {
        return Response.json({
          tracks: [{ id: "t2", name: "Roses", duration_ms: 210_000, artists: [{ id: "art1", name: "benny blanco" }] }],
        });
      }
      if (url.includes("/v1/artists/art1")) {
        return Response.json({ genres: ["pop", "electropop"] });
      }
      return new Response("not found", { status: 404 });
    };

    const client = new SpotifyClient(mockFetch);
    const searchRes = await client.searchTracks("Eastside", "US", 5, ENV);
    expect(searchRes).toHaveLength(1);
    expect(searchRes[0].id).toBe("0d2iYfpKoM0QCKvcLCkBao");
    expect(searchRes[0].artworkUrl).toBe("https://i.scdn.co/image/large");

    const albumTracks = await client.getAlbumTracks("alb1", "US", ENV);
    expect(albumTracks).toHaveLength(1);
    expect(albumTracks[0].album).toBe("FRIENDS KEEP SECRETS");

    const artistTracks = await client.getArtistTopTracks("art1", "US", ENV);
    expect(artistTracks).toHaveLength(1);
    expect(artistTracks[0].title).toBe("Roses");

    const meta = await client.getMetadata(
      { title: "Eastside", artist: "benny blanco", isrc: "USUM71809132" },
      "US",
      ENV,
    );
    expect(meta).toEqual({
      album: "FRIENDS KEEP SECRETS",
      releaseDate: "2018-12-07",
      genres: ["pop", "electropop"],
      label: "Friends Keep Secrets/Interscope",
      coverUrl: "https://i.scdn.co/image/album640",
      isrc: "USUM71809132",
    });
    expect(tokenCalls).toBe(1);
  });

  test("parses __NEXT_DATA__ and base64 initial-state Embed HTML", () => {
    const client = new SpotifyClient();

    const nextDataJson = JSON.stringify({
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                name: "Eastside",
                duration: 173_799,
                artists: [{ name: "benny blanco" }, { name: "Halsey" }],
                coverArt: { sources: [{ url: "https://i.scdn.co/image/cover", width: 640 }] },
              },
            },
          },
        },
      },
    });
    const nextHtml = `<html><script id="__NEXT_DATA__" type="application/json">${nextDataJson}</script></html>`;
    const parsedTrack = client.parseEmbedHtml(nextHtml, "track", "0d2iYfpKoM0QCKvcLCkBao");
    expect(parsedTrack).toHaveLength(1);
    expect(parsedTrack[0].artists).toEqual(["benny blanco", "Halsey"]);

    const initialStateObj = {
      data: {
        entity: {
          name: "Lạc Trôi",
          coverArt: { sources: [{ url: "https://i.scdn.co/image/vn", width: 640 }] },
          trackList: [
            {
              title: "Lạc Trôi",
              subtitle: "Sơn\u00A0Tùng\u00A0M-TP",
              duration: 233_000,
              uri: "spotify:track:1234567890123456789012",
            },
          ],
        },
      },
    };
    const initialHtml = `<html><script id="initial-state" type="text/plain">${encodeBase64Utf8(JSON.stringify(initialStateObj))}</script></html>`;
    const parsedAlbum = client.parseEmbedHtml(initialHtml, "album", "alb1234567890123456789");
    expect(parsedAlbum).toHaveLength(1);
    expect(parsedAlbum[0].title).toBe("Lạc Trôi");
    expect(parsedAlbum[0].artists).toEqual(["Sơn Tùng M-TP"]);
  });

  test("falls back to artist search when /artists/{id}/top-tracks returns 403", async () => {
    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url === "https://accounts.spotify.com/api/token") {
        return Response.json({ access_token: "tok", expires_in: 3600 });
      }
      if (url.includes("/v1/artists/art403/top-tracks")) {
        return new Response("", { status: 403 });
      }
      if (url.includes("/v1/artists/art403")) {
        return Response.json({ id: "art403", name: "benny blanco" });
      }
      if (url.includes("/v1/search?")) {
        return Response.json({
          tracks: {
            items: [
              { id: "trk-a", name: "Eastside", type: "track", duration_ms: 173_000, artists: [{ id: "art403", name: "benny blanco" }] },
              { id: "trk-b", name: "Other Song", type: "track", duration_ms: 180_000, artists: [{ id: "other", name: "Someone" }] },
            ],
          },
        });
      }
      return new Response("", { status: 404 });
    };

    const client = new SpotifyClient(mockFetch);
    const tracks = await client.getArtistTopTracks("art403", "US", ENV);
    expect(tracks).toHaveLength(1);
    expect(tracks[0].id).toBe("trk-a");
  });
});

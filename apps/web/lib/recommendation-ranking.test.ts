import { describe, expect, it } from "vitest";

import {
  FOR_YOU_COMMUNITY_REASON,
  rankForYouRecommendations,
  type RecommendationCandidate,
} from "@/lib/recommendation-ranking";

function makeCandidate(
  id: string,
  genre: string,
  favourited: number,
): RecommendationCandidate {
  return {
    id,
    title: `title-${id}`,
    channelTitle: "channel",
    genre,
    favourited,
    description: "desc",
  };
}

describe("rankForYouRecommendations", () => {
  it("returns an empty list for empty candidates", () => {
    expect(rankForYouRecommendations({ candidates: [] })).toEqual([]);
  });

  it("excludes seen, hidden, and already-favourited ids", () => {
    const candidates = [
      makeCandidate("aaaaaaaaaaa", "Death Metal", 100),
      makeCandidate("bbbbbbbbbbb", "Death Metal", 90),
    ];

    const result = rankForYouRecommendations({
      candidates,
      preferredGenres: ["death metal"],
      excludedIds: new Set(["aaaaaaaaaaa"]),
    });

    expect(result.map((video) => video.id)).toEqual(["bbbbbbbbbbb"]);
  });

  it("ranks in-taste candidates above out-of-taste candidates", () => {
    const candidates = [
      makeCandidate("popular-outside", "Pop", 500),
      makeCandidate("modest-in-taste", "Doom Metal", 20),
    ];

    const result = rankForYouRecommendations({
      candidates,
      preferredGenres: ["doom metal"],
    });

    expect(result.map((video) => video.id)).toEqual([
      "modest-in-taste",
      "popular-outside",
    ]);
  });

  it("orders within a taste bucket by favourite count", () => {
    const candidates = [
      makeCandidate("low", "Thrash Metal", 10),
      makeCandidate("high", "Thrash Metal", 300),
      makeCandidate("mid", "Thrash Metal", 150),
    ];

    const result = rankForYouRecommendations({
      candidates,
      preferredGenres: ["thrash metal"],
    });

    expect(result.map((video) => video.id)).toEqual(["high", "mid", "low"]);
  });

  it("degrades to a pure popularity ranking when no taste signal exists", () => {
    const candidates = [
      makeCandidate("low", "Any Genre", 5),
      makeCandidate("high", "Any Genre", 50),
    ];

    const result = rankForYouRecommendations({ candidates });

    expect(result.map((video) => video.id)).toEqual(["high", "low"]);
    expect(result.every((video) => video.reason === FOR_YOU_COMMUNITY_REASON)).toBe(true);
  });

  it("falls back to favourite genres when no explicit preference exists", () => {
    const candidates = [
      makeCandidate("in-favourite-genre", "Black Metal", 30),
      makeCandidate("elsewhere", "Jazz", 400),
    ];

    const result = rankForYouRecommendations({
      candidates,
      favouriteGenres: ["black metal"],
    });

    expect(result[0].id).toBe("in-favourite-genre");
    expect(result[0].reason).toBe("Because you like Black Metal");
  });

  it("prefers explicit preferences over inferred favourites", () => {
    const candidates = [
      makeCandidate("explicit", "Power Metal", 1),
      makeCandidate("inferred", "Death Metal", 999),
    ];

    const result = rankForYouRecommendations({
      candidates,
      preferredGenres: ["power metal"],
      favouriteGenres: ["death metal"],
    });

    expect(result[0].id).toBe("explicit");
  });

  it("caps the result at the requested limit", () => {
    const candidates = Array.from({ length: 10 }, (_, index) =>
      makeCandidate(`${String(index).padStart(11, "a")}`, "Metal", index + 1),
    );

    const result = rankForYouRecommendations({ candidates, limit: 3 });

    expect(result).toHaveLength(3);
  });

  it("matches genres case-insensitively", () => {
    const candidates = [makeCandidate("video", "Doom Metal", 10)];

    const result = rankForYouRecommendations({
      candidates,
      preferredGenres: ["DOOM metal"],
    });

    expect(result[0].reason).toBe("Because you like Doom Metal");
  });
});

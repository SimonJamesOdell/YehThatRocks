import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/top-videos-cache", () => ({
  getTopVideosFast: vi.fn(),
  warmTopVideos: vi.fn(),
}));
vi.mock("@/lib/player-preference-data", () => ({
  getPlayerPreferencesForUser: vi.fn(),
}));
vi.mock("@/lib/catalog-data-favourites", () => ({
  getFavouriteVideos: vi.fn(),
  fetchFavouriteVideoIds: vi.fn(),
}));
vi.mock("@/lib/catalog-data-hidden", () => ({
  getHiddenVideoIdsForUser: vi.fn(),
}));
vi.mock("@/lib/catalog-data-history", () => ({
  getSeenVideoIdsForUser: vi.fn(),
}));

import { getTopVideosFast, warmTopVideos } from "@/lib/top-videos-cache";
import { getPlayerPreferencesForUser } from "@/lib/player-preference-data";
import { getFavouriteVideos, fetchFavouriteVideoIds } from "@/lib/catalog-data-favourites";
import { getHiddenVideoIdsForUser } from "@/lib/catalog-data-hidden";
import { getSeenVideoIdsForUser } from "@/lib/catalog-data-history";
import { getForYouRecommendations } from "@/lib/recommendations";

function makeVideo(id: string, genre: string, favourited: number) {
  return {
    id,
    title: `title-${id}`,
    channelTitle: "channel",
    genre,
    favourited,
    description: "desc",
  };
}

describe("getForYouRecommendations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(warmTopVideos).mockImplementation(() => {});
    vi.mocked(getTopVideosFast).mockResolvedValue([]);
    vi.mocked(getPlayerPreferencesForUser).mockResolvedValue({
      autoplayEnabled: null,
      volume: null,
      autoplayMix: { top100: 25, favourites: 25, newest: 25, random: 25 },
      autoplayGenreFilters: [],
    });
    vi.mocked(getFavouriteVideos).mockResolvedValue([]);
    vi.mocked(fetchFavouriteVideoIds).mockResolvedValue(new Set());
    vi.mocked(getHiddenVideoIdsForUser).mockResolvedValue(new Set());
    vi.mocked(getSeenVideoIdsForUser).mockResolvedValue(new Set());
  });

  it("tunes recommendations to explicit preferences and excludes personal history", async () => {
    vi.mocked(getTopVideosFast).mockResolvedValue([
      makeVideo("doom1", "Doom Metal", 100),
      makeVideo("doom2", "Doom Metal", 50),
      makeVideo("pop1", "Pop", 500),
    ]);
    vi.mocked(getPlayerPreferencesForUser).mockResolvedValue({
      autoplayEnabled: null,
      volume: null,
      autoplayMix: { top100: 25, favourites: 25, newest: 25, random: 25 },
      autoplayGenreFilters: ["doom metal"],
    });
    vi.mocked(fetchFavouriteVideoIds).mockResolvedValue(new Set(["doom1"]));

    const result = await getForYouRecommendations({ isAuthenticated: true, userId: 7 });

    expect(result.tasteGenres).toEqual(["doom metal"]);
    expect(result.recommendations.map((video) => video.id)).toEqual(["doom2", "pop1"]);
    expect(result.recommendations[0].reason).toBe("Because you like Doom Metal");
  });

  it("degrades to a popularity ranking for anonymous users", async () => {
    vi.mocked(getTopVideosFast).mockResolvedValue([
      makeVideo("a", "Metal", 10),
      makeVideo("b", "Metal", 100),
    ]);

    const result = await getForYouRecommendations({ isAuthenticated: false });

    expect(result.tasteGenres).toEqual([]);
    expect(result.recommendations.map((video) => video.id)).toEqual(["b", "a"]);
    expect(getPlayerPreferencesForUser).not.toHaveBeenCalled();
    expect(getFavouriteVideos).not.toHaveBeenCalled();
  });

  it("infers taste genres from favourites when no explicit preference exists", async () => {
    vi.mocked(getTopVideosFast).mockResolvedValue([
      makeVideo("black1", "Black Metal", 30),
      makeVideo("jazz1", "Jazz", 400),
    ]);
    vi.mocked(getFavouriteVideos).mockResolvedValue([makeVideo("fav1", "Black Metal", 1)]);

    const result = await getForYouRecommendations({ isAuthenticated: true, userId: 7 });

    expect(result.tasteGenres).toEqual(["Black Metal"]);
    expect(result.recommendations[0].id).toBe("black1");
    expect(result.recommendations[0].reason).toBe("Because you like Black Metal");
  });
});

"use client";

import { useEffect, useMemo, useState } from "react";

import type { VideoRecord } from "@/lib/catalog";
import { CloseLink } from "@/components/close-link";
import { LeaderboardVideoLink } from "@/components/leaderboard-video-link";
import { OverlayHeader } from "@/components/overlay-header";
import { RouteLoaderContractRow } from "@/components/route-loader-contract-row";
import { useLiveSearchParams } from "@/hooks/use-live-search-params";
import { fetchJsonWithLoaderContract } from "@/lib/frontend-data-loader";
import { filterHiddenVideos } from "@/lib/video-list-utils";

type TrendingPayload = {
  videos?: VideoRecord[];
};

const TRENDING_LIMIT = 40;
const TRENDING_FIRST_LOAD_TIMEOUT_MS = 6_500;

export function TrendingLoader({
  isAuthenticated,
  hiddenVideoIds = [],
}: {
  isAuthenticated: boolean;
  hiddenVideoIds?: string[];
}) {
  const searchParams = useLiveSearchParams();
  const activeVideoId = searchParams.get("v");
  const hiddenVideoIdSet = useMemo(() => new Set(hiddenVideoIds), [hiddenVideoIds]);

  const [videos, setVideos] = useState<VideoRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);

    const load = async () => {
      const result = await fetchJsonWithLoaderContract<TrendingPayload>({
        input: `/api/videos/trending?count=${TRENDING_LIMIT}`,
        init: { method: "GET", cache: "no-store" },
        timeoutMs: TRENDING_FIRST_LOAD_TIMEOUT_MS,
        failureMessage: "Could not load trending videos. Please retry.",
      });

      if (cancelled) {
        return;
      }

      if (!result.ok) {
        setError(result.message);
        setIsLoading(false);
        return;
      }

      const next = Array.isArray(result.data.videos)
        ? filterHiddenVideos(result.data.videos, hiddenVideoIdSet)
        : [];

      setVideos(next);
      setIsLoading(false);
    };

    void load();

    return () => {
      cancelled = true;
    };
  }, [hiddenVideoIdSet, retryNonce]);

  return (
    <>
      <OverlayHeader close={false}>
        <div className="newPageHeaderLeft">
          <strong>Trending</strong>
        </div>
        <CloseLink />
      </OverlayHeader>

      <p className="rightRailStatus">Most favourited in the last 7 days.</p>

      {videos.length === 0 ? (
        isLoading ? (
          <RouteLoaderContractRow
            className="artistLoadingCenter"
            isLoading={isLoading}
            loadingLabel="Loading trending..."
            error={null}
            onRetry={null}
          />
        ) : error ? (
          <RouteLoaderContractRow
            className="artistLoadingCenter"
            isLoading={false}
            error={error}
            onRetry={() => setRetryNonce((value) => value + 1)}
          />
        ) : (
          <p className="rightRailStatus">No favourites yet this week — check back soon.</p>
        )
      ) : (
        <>
          <div className="trackStack spanTwoColumns">
            {videos.map((track, index) => (
              <LeaderboardVideoLink
                key={track.id}
                track={track}
                index={index}
                isAuthenticated={isAuthenticated}
                isActive={track.id === activeVideoId}
              />
            ))}
          </div>

          <RouteLoaderContractRow error={error} onRetry={error ? () => setRetryNonce((value) => value + 1) : null} />
        </>
      )}
    </>
  );
}

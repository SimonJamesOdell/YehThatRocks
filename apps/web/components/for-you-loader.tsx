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

type ForYouPayload = {
  recommendations?: Array<VideoRecord & { reason?: string }>;
  tasteGenres?: string[];
};

type ForYouTrack = VideoRecord & { reason?: string };

const FOR_YOU_LIMIT = 40;
const FOR_YOU_FIRST_LOAD_TIMEOUT_MS = 6_500;

export function ForYouLoader({
  isAuthenticated,
  hiddenVideoIds = [],
}: {
  isAuthenticated: boolean;
  hiddenVideoIds?: string[];
}) {
  const searchParams = useLiveSearchParams();
  const activeVideoId = searchParams.get("v");
  const hiddenVideoIdSet = useMemo(() => new Set(hiddenVideoIds), [hiddenVideoIds]);

  const [videos, setVideos] = useState<ForYouTrack[]>([]);
  const [tasteGenres, setTasteGenres] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);

    const load = async () => {
      const result = await fetchJsonWithLoaderContract<ForYouPayload>({
        input: `/api/recommendations?limit=${FOR_YOU_LIMIT}`,
        init: { method: "GET", cache: "no-store" },
        timeoutMs: FOR_YOU_FIRST_LOAD_TIMEOUT_MS,
        failureMessage: "Could not load recommendations. Please retry.",
      });

      if (cancelled) {
        return;
      }

      if (!result.ok) {
        setError(result.message);
        setIsLoading(false);
        return;
      }

      const recommendations = Array.isArray(result.data.recommendations)
        ? filterHiddenVideos(result.data.recommendations, hiddenVideoIdSet) as ForYouTrack[]
        : [];

      setVideos(recommendations);
      setTasteGenres(Array.isArray(result.data.tasteGenres) ? result.data.tasteGenres : []);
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
          <strong>For You</strong>
        </div>
        <CloseLink />
      </OverlayHeader>

      {tasteGenres.length > 0 ? (
        <p className="rightRailStatus">
          Tuned to: {tasteGenres.slice(0, 6).join(", ")}
        </p>
      ) : null}

      {videos.length === 0 ? (
        <RouteLoaderContractRow
          className="artistLoadingCenter"
          isLoading={isLoading}
          loadingLabel="Finding picks for you..."
          error={error ?? (!isLoading ? "Unable to load recommendations right now." : null)}
          onRetry={!isLoading ? () => setRetryNonce((value) => value + 1) : null}
        />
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
                reason={track.reason}
              />
            ))}
          </div>

          <RouteLoaderContractRow error={error} onRetry={error ? () => setRetryNonce((value) => value + 1) : null} />
        </>
      )}
    </>
  );
}

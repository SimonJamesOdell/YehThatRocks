"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { EVENT_NAMES, listenToAppEvent } from "@/lib/events-contract";
import { buildYouTubeThumbnailUrl } from "@/lib/video-thumbnail-url";
import { AmbientPlasmaLayer } from "@/components/ambient-plasma-layer";

type AmbientBackdropProps = {
  videoId: string;
  /** Hide the backdrop (e.g. while the desktop intro plays). Defaults to visible. */
  visible?: boolean;
};

/**
 * Full-bleed, blurred, darkened thumbnail backdrop that crossfades whenever the
 * now-playing video changes and gently "breathes" while playback is active
 * (T1-1 + T3-2).
 *
 * Two fixed slots alternate: the incoming slot fades in while the outgoing slot
 * fades out. Keeping exactly two slots avoids animation/transition interplay and
 * post-transition pruning. The backdrop is decorative, so it's hidden from the
 * accessibility tree; the existing `.backdrop` gradient sits above it to provide
 * darkening and the brand's red glow.
 */
export function AmbientBackdrop({ videoId, visible = true }: AmbientBackdropProps) {
  const [slots, setSlots] = useState<[string, string]>([videoId, ""]);
  const [activeIndex, setActiveIndex] = useState<0 | 1>(0);
  const [isPlaying, setIsPlaying] = useState(false);
  // Reveal state always starts false on BOTH server and client, so the first
  // render can never produce a hydration mismatch regardless of the shell's
  // intro state. After mount it follows the `visible` prop: on the home page
  // the intro keeps it hidden and the fade-in fires once the intro completes;
  // on other routes it reveals immediately after hydration.
  const [revealed, setRevealed] = useState(false);
  const lastVideoIdRef = useRef(videoId);

  useLayoutEffect(() => {
    setRevealed(visible !== false);
  }, [visible]);

  useLayoutEffect(() => {
    if (lastVideoIdRef.current === videoId) {
      return;
    }
    lastVideoIdRef.current = videoId;
    const nextIndex = activeIndex === 0 ? 1 : 0;
    setSlots((previous) => {
      const next: [string, string] = [previous[0], previous[1]];
      next[nextIndex] = videoId;
      return next;
    });
    setActiveIndex(nextIndex);
  }, [videoId, activeIndex]);

  useEffect(() => {
    return listenToAppEvent(EVENT_NAMES.PLAYBACK_STATE_CHANGED, ({ isPlaying }) => {
      setIsPlaying(isPlaying);
    });
  }, []);

  return (
    <div
      className={`ambientBackdrop${isPlaying ? " ambientBackdropPlaying" : ""}`}
      style={{ opacity: revealed ? 1 : 0 }}
      aria-hidden="true"
    >
      {([0, 1] as const).map((index) => {
        const slotVideoId = slots[index];
        const url = slotVideoId ? buildYouTubeThumbnailUrl(slotVideoId, "hqdefault") : null;
        const isActive = index === activeIndex && url !== null;
        return (
          <div
            key={index}
            className="ambientBackdropLayer"
            style={{
              backgroundImage: url ? `url("${url}")` : undefined,
              opacity: isActive ? 1 : 0,
            }}
          />
        );
      })}
      <AmbientPlasmaLayer
        videoId={videoId}
        isPlaying={isPlaying}
        visible={revealed}
      />
    </div>
  );
}

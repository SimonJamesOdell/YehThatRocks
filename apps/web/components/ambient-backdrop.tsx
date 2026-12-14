"use client";

import { useLayoutEffect, useRef, useState } from "react";

import { buildYouTubeThumbnailUrl } from "@/lib/video-thumbnail-url";

type AmbientBackdropProps = {
  videoId: string;
};

/**
 * Full-bleed, blurred, darkened thumbnail backdrop that crossfades whenever the
 * now-playing video changes.
 *
 * Two fixed slots alternate: the incoming slot fades in while the outgoing slot
 * fades out. Keeping exactly two slots avoids animation/transition interplay and
 * post-transition pruning. The backdrop is decorative, so it's hidden from the
 * accessibility tree; the existing `.backdrop` gradient sits above it to provide
 * darkening and the brand's red glow.
 */
export function AmbientBackdrop({ videoId }: AmbientBackdropProps) {
  const [slots, setSlots] = useState<[string, string]>([videoId, ""]);
  const [activeIndex, setActiveIndex] = useState<0 | 1>(0);
  const lastVideoIdRef = useRef(videoId);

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

  return (
    <div className="ambientBackdrop" aria-hidden="true">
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
    </div>
  );
}

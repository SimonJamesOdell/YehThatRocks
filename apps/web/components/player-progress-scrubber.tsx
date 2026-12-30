"use client";

import { ChangeEvent, useEffect, useRef, useState } from "react";

import { useStoryboardDescriptor } from "@/hooks/use-storyboard-descriptor";
import { formatPlaybackTime } from "@/components/player-formatters";
import { buildScrubFrameStyle, resolveScrubFrame } from "@/lib/storyboard-preview";

type PlayerProgressScrubberProps = {
  videoId: string;
  currentTime: number;
  duration: number;
  /** Called with the committed seek target (on pointer release, or immediately for keyboard). */
  onSeek: (seconds: number) => void;
  /** Propagates "user is actively scrubbing" so the player can pause stall detection. */
  onScrubbingChange?: (scrubbing: boolean) => void;
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Seek bar with a storyboard frame preview.
 *
 * While the handle is dragged with a pointer, the seek is *deferred*: the bar
 * shows the frame (and timestamp) at the pending position instead of
 * live-seeking the player. Releasing commits the seek. Keyboard adjustments
 * (focus + arrows) still seek immediately — no pointer drag is in progress, so
 * the native range-input keyboard flow is preserved.
 *
 * When the current video has no storyboard, the preview degrades to a
 * timestamp-only pill.
 */
export function PlayerProgressScrubber({
  videoId,
  currentTime,
  duration,
  onSeek,
  onScrubbingChange,
}: PlayerProgressScrubberProps) {
  const descriptor = useStoryboardDescriptor(videoId);
  const safeDuration = Math.max(0, Number.isFinite(duration) ? duration : 0);
  const safeCurrentTime = clamp(
    Number.isFinite(currentTime) ? currentTime : 0,
    0,
    safeDuration || Number.MAX_SAFE_INTEGER,
  );

  const [isScrubbing, setIsScrubbing] = useState(false);
  /** Non-null only while a pointer drag is in progress — the pending seek target. */
  const [pendingTime, setPendingTime] = useState<number | null>(null);
  const pendingTimeRef = useRef<number | null>(null);
  const isPointerDraggingRef = useRef(false);
  pendingTimeRef.current = pendingTime;

  const setScrubbing = (next: boolean) => {
    setIsScrubbing(next);
    onScrubbingChange?.(next);
  };

  // Clear any in-flight drag when the video changes.
  useEffect(() => {
    isPointerDraggingRef.current = false;
    setPendingTime(null);
    setIsScrubbing(false);
    onScrubbingChange?.(false);
  }, [videoId, onScrubbingChange]);

  const beginDrag = () => {
    isPointerDraggingRef.current = true;
    setScrubbing(true);
    setPendingTime(safeCurrentTime);
  };

  const commitPending = () => {
    const wasDragging = isPointerDraggingRef.current;
    isPointerDraggingRef.current = false;
    const target = pendingTimeRef.current;
    setScrubbing(false);
    setPendingTime(null);
    if (wasDragging && target !== null) {
      onSeek(target);
    }
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextTime = clamp(Number(event.target.value) || 0, 0, safeDuration || Number.MAX_SAFE_INTEGER);
    if (isPointerDraggingRef.current) {
      // Pointer drag in progress: preview only, commit on release.
      setPendingTime(nextTime);
      return;
    }
    onSeek(nextTime);
  };

  const displayTime = pendingTime ?? safeCurrentTime;
  const displayPercent = safeDuration > 0 ? clamp((displayTime / safeDuration) * 100, 0, 100) : 0;
  // Keep the floating preview inside the bar's horizontal bounds at the edges.
  const previewPercent = clamp(displayPercent, 8, 92);
  const displayLabel = formatPlaybackTime(displayTime);
  const previewFrame = pendingTime !== null ? resolveScrubFrame(descriptor, pendingTime) : null;
  const showPreview = pendingTime !== null || isScrubbing;

  return (
    <div className="overlayProgressWrap">
      {showPreview ? (
        <div
          className="overlayProgressPreview"
          style={{ left: `${previewPercent}%` }}
          aria-hidden="true"
        >
          {previewFrame ? (
            <span
              className="overlayProgressPreviewFrame"
              style={buildScrubFrameStyle(previewFrame)}
            />
          ) : null}
          <span className="overlayProgressPreviewTime">{displayLabel}</span>
        </div>
      ) : null}
      <input
        type="range"
        className="overlayProgress"
        min={0}
        max={Math.max(1, safeDuration)}
        step={0.5}
        value={pendingTime !== null ? pendingTime : safeCurrentTime}
        onChange={handleChange}
        onPointerDown={beginDrag}
        onPointerUp={commitPending}
        onPointerCancel={commitPending}
        onMouseDown={beginDrag}
        onMouseUp={commitPending}
        onTouchStart={beginDrag}
        onTouchEnd={commitPending}
        onKeyDown={() => setScrubbing(true)}
        onKeyUp={() => setScrubbing(false)}
        onFocus={() => setScrubbing(true)}
        onBlur={() => {
          if (isPointerDraggingRef.current) {
            commitPending();
          } else {
            setScrubbing(false);
          }
        }}
        aria-label={`Seek position ${formatPlaybackTime(displayTime)} of ${formatPlaybackTime(safeDuration)}`}
      />
    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";

import {
  blendPlasmaColors,
  fillPlasmaImageData,
  normalizeVideoPaletteTimeline,
  PLASMA_CANVAS_HEIGHT,
  PLASMA_CANVAS_WIDTH,
  PLASMA_FRAME_INTERVAL_MS,
  samplePaletteAtTime,
  type PlasmaColors,
  type VideoPaletteTimeline,
} from "@/lib/ambient-plasma";
import { EVENT_NAMES, listenToAppEvent } from "@/lib/events-contract";

const TIMELINE_CACHE_MAX_ENTRIES = 60;

/**
 * In-memory cache of palette timelines keyed by video id. `null` marks a video
 * whose palette the server answered but could not build (no storyboard), so we
 * don't re-request it on every navigation.
 */
const timelineCache = new Map<string, VideoPaletteTimeline | null>();

function rememberTimeline(videoId: string, timeline: VideoPaletteTimeline | null) {
  if (timelineCache.has(videoId)) {
    timelineCache.delete(videoId);
  }
  timelineCache.set(videoId, timeline);
  while (timelineCache.size > TIMELINE_CACHE_MAX_ENTRIES) {
    const oldest = timelineCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    timelineCache.delete(oldest);
  }
}

type AmbientPlasmaLayerProps = {
  videoId: string;
  isPlaying: boolean;
  visible: boolean;
};

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Canvas layer that paints a slow plasma field using the dominant colours of
 * the video at the current playback position.
 *
 * The palette timeline comes from `/api/videos/palette` (built server-side
 * from YouTube's storyboard frames — the embedded player is cross-origin, so
 * its pixels cannot be read from the page). The layer stays invisible until a
 * palette is loaded and drawn, so the thumbnail backdrop underneath remains
 * the fallback whenever the palette is unavailable.
 */
export function AmbientPlasmaLayer({ videoId, isPlaying, visible }: AmbientPlasmaLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageDataRef = useRef<ImageData | null>(null);
  const currentPaletteRef = useRef<PlasmaColors | null>(null);
  const timeRef = useRef(0);
  const isPlayingRef = useRef(isPlaying);
  const redrawRef = useRef<(() => void) | null>(null);
  const [timeline, setTimeline] = useState<VideoPaletteTimeline | null>(null);
  const [plasmaReady, setPlasmaReady] = useState(false);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    if (!videoId) {
      return;
    }

    // Playback position is per-video; never carry a timestamp across tracks.
    timeRef.current = 0;

    if (timelineCache.has(videoId)) {
      const cached = timelineCache.get(videoId) ?? null;
      setTimeline(cached);
      return;
    }

    // Drop the previous video's palette immediately so it can never linger
    // over the new track while its palette loads (thumbnail shows instead).
    setTimeline(null);

    let cancelled = false;
    const controller = new AbortController();

    const load = async () => {
      try {
        const response = await fetch(
          `/api/videos/palette?v=${encodeURIComponent(videoId)}`,
          { signal: controller.signal },
        );
        if (!response.ok) {
          return;
        }
        const payload: unknown = await response.json();
        const normalized = normalizeVideoPaletteTimeline(payload);
        if (cancelled) {
          return;
        }
        rememberTimeline(videoId, normalized);
        setTimeline(normalized);
      } catch {
        // Palette unavailable — the thumbnail backdrop stays in place.
      }
    };

    void load();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [videoId]);

  useEffect(() => {
    return listenToAppEvent(EVENT_NAMES.PLAYBACK_TIME_UPDATED, ({ currentTime }) => {
      timeRef.current = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
      // While paused, the rAF loop is stopped — repaint immediately so a seek
      // still updates the plasma to the new scene's colours.
      if (!isPlayingRef.current) {
        redrawRef.current?.();
      }
    });
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !timeline || !timeline.frames.length) {
      setPlasmaReady(false);
      return;
    }

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) {
      return;
    }

    if (prefersReducedMotion()) {
      // Static thumbnail backdrop is the reduced-motion presentation.
      setPlasmaReady(false);
      return;
    }

    if (!imageDataRef.current || imageDataRef.current.width !== canvas.width || imageDataRef.current.height !== canvas.height) {
      imageDataRef.current = ctx.createImageData(canvas.width, canvas.height);
    }
    const imageData = imageDataRef.current;

    const drawFrame = (timeSec: number, animationSec: number, snap: boolean) => {
      const target = samplePaletteAtTime(timeline.frames, timeSec);
      if (!target) {
        return false;
      }
      const palette = snap || !currentPaletteRef.current
        ? target
        : blendPlasmaColors(currentPaletteRef.current, target, 0.09);
      currentPaletteRef.current = palette;
      fillPlasmaImageData(
        imageData.data,
        canvas.width,
        canvas.height,
        palette,
        animationSec,
      );
      ctx.putImageData(imageData, 0, 0);
      return true;
    };

    // Always paint one frame immediately (covers paused seeks/restores).
    if (drawFrame(timeRef.current, performance.now() / 1000, true)) {
      setPlasmaReady(true);
    }
    redrawRef.current = () => {
      drawFrame(timeRef.current, performance.now() / 1000, false);
    };

    if (!isPlaying || !visible) {
      return () => {
        redrawRef.current = null;
      };
    }

    let rafId = 0;
    let lastDrawAt = 0;

    const tick = (now: number) => {
      rafId = window.requestAnimationFrame(tick);
      if (now - lastDrawAt < PLASMA_FRAME_INTERVAL_MS) {
        return;
      }
      lastDrawAt = now;
      drawFrame(timeRef.current, now / 1000, false);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
      redrawRef.current = null;
    };
  }, [timeline, isPlaying, visible]);

  return (
    <canvas
      ref={canvasRef}
      className={`ambientBackdropPlasma${plasmaReady ? " ambientBackdropPlasmaActive" : ""}`}
      width={PLASMA_CANVAS_WIDTH}
      height={PLASMA_CANVAS_HEIGHT}
      aria-hidden="true"
    />
  );
}

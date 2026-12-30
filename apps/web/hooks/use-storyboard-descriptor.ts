"use client";

import { useEffect, useState } from "react";

import {
  normalizeStoryboardDescriptor,
  type VideoStoryboardDescriptor,
} from "@/lib/storyboard-preview";

const DESCRIPTOR_CACHE_MAX_ENTRIES = 60;

/**
 * In-memory cache of storyboard descriptors keyed by video id. `null` marks a
 * video without a storyboard so we don't re-request it on every navigation.
 */
const descriptorCache = new Map<string, VideoStoryboardDescriptor | null>();

function rememberDescriptor(videoId: string, descriptor: VideoStoryboardDescriptor | null) {
  if (descriptorCache.has(videoId)) {
    descriptorCache.delete(videoId);
  }
  descriptorCache.set(videoId, descriptor);
  while (descriptorCache.size > DESCRIPTOR_CACHE_MAX_ENTRIES) {
    const oldest = descriptorCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    descriptorCache.delete(oldest);
  }
}

/**
 * Fetch the storyboard descriptor for the currently playing video. Returns
 * `null` until loaded or when the video has no storyboard.
 */
export function useStoryboardDescriptor(videoId: string): VideoStoryboardDescriptor | null {
  const [descriptor, setDescriptor] = useState<VideoStoryboardDescriptor | null>(() =>
    videoId ? descriptorCache.get(videoId) ?? null : null,
  );

  useEffect(() => {
    if (!videoId) {
      setDescriptor(null);
      return;
    }

    if (descriptorCache.has(videoId)) {
      setDescriptor(descriptorCache.get(videoId) ?? null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setDescriptor(null);

    async function load() {
      try {
        const response = await fetch(`/api/videos/storyboard?v=${encodeURIComponent(videoId)}`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          return;
        }
        const payload: unknown = await response.json();
        const normalized = normalizeStoryboardDescriptor(payload);
        if (cancelled) {
          return;
        }
        rememberDescriptor(videoId, normalized);
        setDescriptor(normalized);
      } catch {
        // No storyboard — the scrub bar falls back to the time-only pill.
      }
    }

    void load();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [videoId]);

  return descriptor;
}

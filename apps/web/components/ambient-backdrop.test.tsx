import React from "react";
import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AmbientBackdrop } from "@/components/ambient-backdrop";
import { EVENT_NAMES } from "@/lib/events-contract";
import { buildYouTubeThumbnailUrl } from "@/lib/video-thumbnail-url";

function getLayers(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll(".ambientBackdropLayer"));
}

function getActiveLayer(container: HTMLElement): HTMLElement {
  const active = getLayers(container).find((layer) => layer.style.opacity === "1");
  if (!active) {
    throw new Error("expected exactly one active ambient backdrop layer");
  }
  return active;
}

describe("AmbientBackdrop", () => {
  it("renders two layers with the current video thumbnail active", () => {
    const { container } = render(<AmbientBackdrop videoId="AAAAAAAAAAA" />);

    expect(getLayers(container)).toHaveLength(2);

    const active = getActiveLayer(container);
    expect(active.style.backgroundImage).toContain(
      buildYouTubeThumbnailUrl("AAAAAAAAAAA", "hqdefault"),
    );
  });

  it("crossfades to the new thumbnail when the video changes", () => {
    const { container, rerender } = render(<AmbientBackdrop videoId="AAAAAAAAAAA" />);

    rerender(<AmbientBackdrop videoId="BBBBBBBBBBB" />);

    const layers = getLayers(container);
    expect(layers).toHaveLength(2);

    const active = getActiveLayer(container);
    expect(active.style.backgroundImage).toContain("BBBBBBBBBBB");

    // The previous thumbnail remains in the inactive slot during the crossfade.
    const backgrounds = layers.map((layer) => layer.style.backgroundImage).join(" ");
    expect(backgrounds).toContain("AAAAAAAAAAA");
    expect(backgrounds).toContain("BBBBBBBBBBB");
  });

  it("keeps the active layer stable when the video id does not change", () => {
    const { container, rerender } = render(<AmbientBackdrop videoId="AAAAAAAAAAA" />);

    rerender(<AmbientBackdrop videoId="AAAAAAAAAAA" />);

    const layers = getLayers(container);
    expect(layers).toHaveLength(2);
    expect(getActiveLayer(container).style.backgroundImage).toContain("AAAAAAAAAAA");
  });

  it("toggles the playing class when playback state changes", () => {
    const { container } = render(<AmbientBackdrop videoId="AAAAAAAAAAA" />);
    const backdrop = container.querySelector(".ambientBackdrop");
    expect(backdrop).toBeTruthy();
    expect(backdrop!.className).not.toContain("ambientBackdropPlaying");

    act(() => {
      window.dispatchEvent(new CustomEvent(EVENT_NAMES.PLAYBACK_STATE_CHANGED, { detail: { isPlaying: true } }));
    });

    expect(backdrop!.className).toContain("ambientBackdropPlaying");
  });
});

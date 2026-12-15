import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TasteEditor } from "@/components/taste-editor";

const GENRE_PREFERENCES_KEY = "ytr:genre-preferences";

describe("TasteEditor", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        categories: [
          { genre: "Doom Metal" },
          { genre: "Thrash Metal" },
          { genre: "Black Metal" },
        ],
      }),
    }));
  });

  it("opens, loads genre options, toggles, and saves locally for guests", async () => {
    const onSaved = vi.fn();
    render(<TasteEditor isAuthenticated={false} initialGenres={[]} onSaved={onSaved} />);

    fireEvent.click(screen.getByRole("button", { name: "Tune taste" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "doom metal" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "doom metal" }));
    fireEvent.click(screen.getByRole("button", { name: "thrash metal" }));
    fireEvent.click(screen.getByRole("button", { name: "Save taste" }));

    expect(onSaved).toHaveBeenCalledWith(["doom metal", "thrash metal"]);
    expect(JSON.parse(localStorage.getItem(GENRE_PREFERENCES_KEY) ?? "null")).toEqual([
      "doom metal",
      "thrash metal",
    ]);
  });

  it("toggles a genre off when clicked again", async () => {
    render(<TasteEditor isAuthenticated={false} initialGenres={["doom metal"]} onSaved={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Tune taste" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "doom metal" })).toBeTruthy();
    });

    const chip = screen.getByRole("button", { name: "doom metal" });
    expect(chip.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("false");
  });

  it("seeds the editor with the initial genres", async () => {
    render(<TasteEditor isAuthenticated={false} initialGenres={["black metal"]} onSaved={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Tune taste" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "black metal" })).toBeTruthy();
    });

    expect(screen.getByRole("button", { name: "black metal" }).getAttribute("aria-pressed")).toBe("true");
  });
});

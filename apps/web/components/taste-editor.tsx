"use client";

import { useCallback, useEffect, useState } from "react";

import { fetchWithAuthRetry } from "@/lib/client-auth-fetch";
import { dispatchAppEvent, EVENT_NAMES } from "@/lib/events-contract";
import { writeGenrePreferences } from "@/lib/genre-preference-store";
import { parseJsonOrNull } from "@/lib/parse-json";

type TasteEditorProps = {
  isAuthenticated: boolean;
  initialGenres: string[];
  onSaved?: (genres: string[]) => void;
};

type CategoriesResponse = {
  categories?: Array<{ genre?: string | null }>;
};

const MAX_TASTE_GENRES = 24;

/**
 * Inline taste editor for the "For You" surface (T2-1).
 *
 * Reuses the existing genre preference store — server-side
 * `autoplayGenreFilters` for signed-in users, localStorage for guests — and the
 * same 24-genre cap enforced by `playerPreferenceMutationSchema`.
 */
export function TasteEditor({ isAuthenticated, initialGenres, onSaved }: TasteEditorProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [genreOptions, setGenreOptions] = useState<string[]>([]);
  const [selectedGenres, setSelectedGenres] = useState<string[]>(initialGenres);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    setSelectedGenres(initialGenres);
  }, [initialGenres]);

  const loadGenres = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/categories", { method: "GET", cache: "no-store" });
      const payload = res.ok ? await parseJsonOrNull<CategoriesResponse>(res) : null;
      const options = [...new Set(
        (payload?.categories ?? [])
          .map((entry) => (typeof entry.genre === "string" ? entry.genre.trim().toLowerCase() : ""))
          .filter((genre) => genre.length > 0),
      )].sort((a, b) => a.localeCompare(b));
      setGenreOptions(options);
    } catch {
      setError("Could not load genres.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  const open = useCallback(() => {
    setIsOpen((current) => {
      const next = !current;
      if (next && genreOptions.length === 0 && !isLoading) {
        void loadGenres();
      }
      return next;
    });
  }, [genreOptions.length, isLoading, loadGenres]);

  const toggleGenre = (genre: string) => {
    setSaved(null);
    setSelectedGenres((current) => {
      if (current.includes(genre)) {
        return current.filter((entry) => entry !== genre);
      }
      if (current.length >= MAX_TASTE_GENRES) {
        return current;
      }
      return [...current, genre];
    });
  };

  const save = async () => {
    setIsSaving(true);
    setSaved(null);
    setError(null);
    const genres = selectedGenres.map((genre) => genre.trim().toLowerCase()).filter((genre) => genre.length > 0);

    if (!isAuthenticated) {
      writeGenrePreferences(genres);
      dispatchAppEvent(EVENT_NAMES.AUTOPLAY_SETTINGS_UPDATED, null);
      setSaved("Taste saved.");
      setIsSaving(false);
      onSaved?.(genres);
      return;
    }

    try {
      const response = await fetchWithAuthRetry("/api/player-preferences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoplayGenreFilters: genres }),
      });
      if (!response.ok) {
        throw new Error("Could not save taste.");
      }
      dispatchAppEvent(EVENT_NAMES.AUTOPLAY_SETTINGS_UPDATED, null);
      setSaved("Taste saved.");
      onSaved?.(genres);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not save taste.");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="tasteEditor">
      <button type="button" className="artistPageMetaLink" onClick={open} aria-expanded={isOpen}>
        {isOpen ? "Close" : "Tune taste"}
      </button>

      {isOpen ? (
        <div className="tasteEditorPanel">
          <p className="tasteEditorHint">
            Pick genres you like — recommendations follow your taste.
            {selectedGenres.length > 0 ? ` ${selectedGenres.length} selected.` : ""}
          </p>

          {isLoading ? <p className="rightRailStatus">Loading genres...</p> : null}

          {genreOptions.length > 0 ? (
            <div className="tasteEditorGenreGrid">
              {genreOptions.map((genre) => {
                const selected = selectedGenres.includes(genre);
                return (
                  <button
                    key={genre}
                    type="button"
                    className={`tasteEditorGenreChip${selected ? " tasteEditorGenreChipSelected" : ""}`}
                    onClick={() => toggleGenre(genre)}
                    aria-pressed={selected}
                  >
                    {genre}
                  </button>
                );
              })}
            </div>
          ) : null}

          {error ? <p className="rightRailStatus rightRailStatusError">{error}</p> : null}
          {saved ? <p className="rightRailStatus">{saved}</p> : null}

          <div className="tasteEditorActions">
            <button type="button" className="artistPageMetaLink" onClick={save} disabled={isSaving}>
              {isSaving ? "Saving..." : "Save taste"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

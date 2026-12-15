import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { getVideosByArtist } from "@/lib/catalog-data";
import { llmChatCompletion } from "@/lib/llm-client";
import { slugifyArtistName } from "@/lib/artist-routing";
import { getMusicBrainzArtistData } from "@/lib/musicbrainz";
import { parseJsonOrNull } from "@/lib/parse-json";
import { buildYouTubeThumbnailUrl } from "@/lib/video-thumbnail-url";

const WIKI_CACHE_VERSION = 4;
const WIKI_CACHE_DIR = path.join(process.cwd(), ".cache", "artist-wiki");
const ENABLE_ARTIST_WIKI_GENERATION = process.env.ENABLE_ARTIST_WIKI_GENERATION === "1";

type LlmMessage = {
  role: "system" | "user";
  content: string;
};

type ExternalSource = {
  title: string;
  url: string;
  snippet: string;
  imageUrl?: string;
};

type ArtistWikiImage = {
  url: string;
  title: string;
  sourceUrl: string;
};

type ArtistWikiSections = {
  overview: string;
  formationAndBackstory: string;
  styleAndInfluences: string;
  members: {
    current: string[];
    former: string[];
    notes: string;
  };
  discography: {
    studioAlbums: string[];
    liveAlbums: string[];
    epsAndCompilations: string[];
    notableTracks: string[];
  };
  legacyAndNotes: string;
  futureEnhancements: {
    wallpapers: string;
    merchandise: string;
  };
};

export type ArtistWikiDocument = {
  version: number;
  artistName: string;
  slug: string;
  generatedAt: string;
  model: string;
  sections: ArtistWikiSections;
  images: ArtistWikiImage[];
  sources: Array<{ title: string; url: string }>;
};

export type ExternalArtistVerification = {
  artistName: string;
  slug: string;
  country: string | null;
  genre: string | null;
  sources: Array<{ title: string; url: string }>;
};

export type WikiGenerationState = 
  | { status: "cached"; wiki: ArtistWikiDocument }
  | { status: "generating" }
  | { status: "error"; message: string; retryable: boolean };

function normalizeImageUrl(value: unknown) {
  const candidate = trimText(value);
  if (!candidate) {
    return "";
  }

  if (!/^https?:\/\//i.test(candidate)) {
    return "";
  }

  // Low-quality TIFF conversion preview URLs frequently break in embeds.
  if (/lossy-page\d+.*\.tif/i.test(candidate)) {
    return "";
  }

  return candidate;
}

function buildYouTubeThumbnail(videoId: string) {
  return buildYouTubeThumbnailUrl(videoId, "hqdefault");
}

function isPlausibleArtistName(value: string) {
  const normalized = value.trim().toLowerCase();

  if (!normalized) {
    return false;
  }

  const blocked = new Set([
    "unknown",
    "unknown artist",
    "youtube",
    "n/a",
    "na",
    "none",
    "null",
    "undefined",
    "test",
  ]);

  if (blocked.has(normalized)) {
    return false;
  }

  // Common YouTube video id shape; not a real artist identity.
  if (/^[a-z0-9_-]{11}$/i.test(normalized)) {
    return false;
  }

  const alphaNumericChars = normalized.replace(/[^a-z0-9]/g, "");

  if (alphaNumericChars.length < 2 || alphaNumericChars.length > 80) {
    return false;
  }

  return true;
}

function isLikelyWikipediaMatch(artistName: string, pageTitle: string) {
  const artistSlug = slugifyArtistName(artistName);
  const titleSlug = slugifyArtistName(pageTitle);

  if (!artistSlug || !titleSlug) {
    return false;
  }

  return titleSlug.includes(artistSlug) || artistSlug.includes(titleSlug);
}

function trimText(value: unknown, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback;
}

function deriveArtistNameFromSlug(slug: string) {
  return slug
    .split("-")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function normalizeList(value: unknown, maxItems = 12) {
  if (!Array.isArray(value)) {
    return [] as string[];
  }

  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean)
    .slice(0, maxItems);
}

function extractFirstJsonObject(value: string) {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fencedMatch?.[1]?.trim() || trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");

  if (start < 0 || end <= start) {
    return null;
  }

  return candidate.slice(start, end + 1);
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function sanitizeWikiDocument(artistName: string, slug: string, model: string, candidate: unknown, fallbackSources: ExternalSource[]): ArtistWikiDocument {
  const safe = asObject(candidate);
  const sectionsRaw = asObject(safe.sections);
  const membersRaw = asObject(sectionsRaw.members);
  const discographyRaw = asObject(sectionsRaw.discography);
  const futureRaw = asObject(sectionsRaw.futureEnhancements);

  const sourceCandidates = Array.isArray(safe.sources) ? safe.sources : [];
  const sources = sourceCandidates
    .map((item) => {
      if (!item || typeof item !== "object") {
        return null;
      }

      const source = item as Record<string, unknown>;
      const title = trimText(source.title);
      const url = trimText(source.url);

      if (!title || !url) {
        return null;
      }

      return { title, url };
    })
    .filter((item): item is { title: string; url: string } => Boolean(item));

  const normalizedSources = sources.length > 0
    ? sources.slice(0, 8)
    : fallbackSources.slice(0, 8).map((item) => ({ title: item.title, url: item.url }));

  const imageCandidates = Array.isArray(safe.images) ? safe.images : [];
  const explicitImages = imageCandidates
    .map((item) => {
      if (!item || typeof item !== "object") {
        return null;
      }

      const image = item as Record<string, unknown>;
      const url = normalizeImageUrl(image.url);

      if (!url) {
        return null;
      }

      return {
        url,
        title: trimText(image.title, artistName),
        sourceUrl: trimText(image.sourceUrl, normalizedSources[0]?.url || ""),
      };
    })
    .filter((item): item is ArtistWikiImage => Boolean(item));

  const fallbackImages = fallbackSources
    .map((source) => {
      const imageUrl = normalizeImageUrl(source.imageUrl);
      if (!imageUrl) {
        return null;
      }

      return {
        url: imageUrl,
        title: source.title,
        sourceUrl: source.url,
      };
    })
    .filter((item): item is ArtistWikiImage => Boolean(item));

  const mergedImages = [...explicitImages, ...fallbackImages];
  const dedupedImages: ArtistWikiImage[] = [];
  const seenImageUrls = new Set<string>();

  for (const image of mergedImages) {
    if (seenImageUrls.has(image.url)) {
      continue;
    }

    seenImageUrls.add(image.url);
    dedupedImages.push(image);

    if (dedupedImages.length >= 6) {
      break;
    }
  }

  return {
    version: WIKI_CACHE_VERSION,
    artistName,
    slug,
    generatedAt: new Date().toISOString(),
    model,
    images: dedupedImages,
    sections: {
      overview: trimText(sectionsRaw.overview, `${artistName} is a notable artist in rock and metal culture.`),
      formationAndBackstory: trimText(sectionsRaw.formationAndBackstory, "Formation and backstory details are still being verified."),
      styleAndInfluences: trimText(sectionsRaw.styleAndInfluences, "Style and influence information is currently being expanded."),
      members: {
        current: normalizeList(membersRaw.current, 16),
        former: normalizeList(membersRaw.former, 16),
        notes: trimText(membersRaw.notes, "Membership records can vary across sources; treat this as a living summary."),
      },
      discography: {
        studioAlbums: normalizeList(discographyRaw.studioAlbums, 25),
        liveAlbums: normalizeList(discographyRaw.liveAlbums, 15),
        epsAndCompilations: normalizeList(discographyRaw.epsAndCompilations, 20),
        notableTracks: normalizeList(discographyRaw.notableTracks, 20),
      },
      legacyAndNotes: trimText(sectionsRaw.legacyAndNotes, "Legacy notes are being assembled from verified public references."),
      futureEnhancements: {
        wallpapers: trimText(
          futureRaw.wallpapers,
          "Downloadable wallpapers and media packs can be added in a future update.",
        ),
        merchandise: trimText(
          futureRaw.merchandise,
          "Official merchandise affiliate links can be integrated here in a future release.",
        ),
      },
    },
    sources: normalizedSources,
  };
}

async function fetchWithTimeout(url: string, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent": "YehThatRocksWikiBot/1.0",
      },
      cache: "force-cache",
    });

    return response;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Source collection ──────────────────────────────────────────────────────

async function fetchWikipediaSource(artistName: string): Promise<ExternalSource | null> {
  try {
    const searchResponse = await fetchWithTimeout(
      `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(artistName)}&limit=1&namespace=0&format=json`,
      4500,
    );

    if (!searchResponse.ok) {
      return null;
    }

    const searchPayload = await parseJsonOrNull<unknown[]>(searchResponse);
    const titles = Array.isArray(searchPayload?.[1]) ? (searchPayload?.[1] as string[]) : [];
    const urls = Array.isArray(searchPayload?.[3]) ? (searchPayload?.[3] as string[]) : [];

    if (!titles[0] || !urls[0]) {
      return null;
    }

    if (!isLikelyWikipediaMatch(artistName, titles[0])) {
      return null;
    }

    const summaryResponse = await fetchWithTimeout(
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(titles[0])}`,
      4500,
    );

    if (!summaryResponse.ok) {
      return {
        title: `Wikipedia: ${titles[0]}`,
        url: urls[0],
        snippet: "Wikipedia page discovered.",
      };
    }

    const summaryPayload = await parseJsonOrNull<{
      extract?: string;
      thumbnail?: { source?: string };
      originalimage?: { source?: string };
    }>(summaryResponse);

    const summaryImage = normalizeImageUrl(summaryPayload?.originalimage?.source)
      || normalizeImageUrl(summaryPayload?.thumbnail?.source)
      || undefined;

    return {
      title: `Wikipedia: ${titles[0]}`,
      url: urls[0],
      snippet: trimText(summaryPayload?.extract, "Wikipedia summary unavailable."),
      imageUrl: summaryImage,
    };
  } catch {
    return null;
  }
}

async function fetchMusicBrainzSource(artistName: string): Promise<ExternalSource | null> {
  try {
    const mbData = await getMusicBrainzArtistData(artistName);
    if (!mbData?.mbid || !mbData.canonicalName) {
      return null;
    }
    const snippetParts = [
      mbData.canonicalName,
      mbData.disambiguation ?? "",
      mbData.tags.slice(0, 6).join(", "),
    ].filter(Boolean);

    return {
      title: `MusicBrainz: ${mbData.canonicalName}`,
      url: `https://musicbrainz.org/artist/${mbData.mbid}`,
      snippet: snippetParts.join(" | "),
    };
  } catch {
    return null;
  }
}

async function fetchCatalogSource(artistName: string): Promise<ExternalSource | null> {
  try {
    const videos = await getVideosByArtist(artistName);
    const firstVideo = videos.find((video: any) => Boolean(video?.id));

    if (!firstVideo?.id) {
      return null;
    }

    return {
      title: `YehThatRocks: ${artistName}`,
      url: `https://yehthatrocks.com/?v=${encodeURIComponent(firstVideo.id)}`,
      snippet: trimText(firstVideo.title, `Top track snapshot for ${artistName}`),
      imageUrl: buildYouTubeThumbnail(firstVideo.id),
    };
  } catch {
    return null;
  }
}

/**
 * DuckDuckGo Instant Answer API — returns structured data for many well-known artists.
 * No API key required. Rate-limited at ~1 req/s for anonymous access.
 */
async function fetchDuckDuckGoSource(artistName: string): Promise<ExternalSource | null> {
  try {
    const response = await fetchWithTimeout(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(`${artistName} musician band`)}&format=json&no_html=1&skip_disambig=1`,
      6000,
    );

    if (!response.ok) {
      return null;
    }

    const payload = await parseJsonOrNull<{
      Abstract?: string;
      AbstractURL?: string;
      AbstractSource?: string;
      AbstractText?: string;
      Heading?: string;
      Image?: string;
      RelatedTopics?: Array<{ Text?: string; FirstURL?: string; Icon?: { URL?: string } }>;
    }>(response);

    if (!payload) {
      return null;
    }

    const abstractText = payload.AbstractText || payload.Abstract || "";
    const abstractUrl = payload.AbstractURL || "";
    const heading = payload.Heading || "";

    // Only use if there's substantive content
    if (!abstractText || abstractText.length < 40) {
      return null;
    }

    // Verify the result is actually about the artist
    const resultLower = `${heading} ${abstractText.slice(0, 200)}`.toLowerCase();
    const artistLower = artistName.toLowerCase();
    if (!resultLower.includes(artistLower)) {
      return null;
    }

    return {
      title: heading || `DuckDuckGo: ${artistName}`,
      url: abstractUrl || `https://duckduckgo.com/?q=${encodeURIComponent(artistName)}+band`,
      snippet: abstractText.slice(0, 500),
      imageUrl: normalizeImageUrl(payload.Image) || undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Collects external sources for an artist from multiple providers.
 * Runs Wikipedia + MusicBrainz + DuckDuckGo + catalog in parallel.
 */
async function collectSources(artistName: string) {
  const [catalog, wikipedia, musicBrainz, duckDuckGo] = await Promise.all([
    fetchCatalogSource(artistName),
    fetchWikipediaSource(artistName),
    fetchMusicBrainzSource(artistName),
    fetchDuckDuckGoSource(artistName),
  ]);

  return [catalog, wikipedia, musicBrainz, duckDuckGo].filter((item): item is ExternalSource => Boolean(item));
}

export async function verifyExternalArtistBySlug(slugHint: string): Promise<ExternalArtistVerification | null> {
  const slug = slugifyArtistName(slugHint);
  if (!slug) {
    return null;
  }

  const derivedName = deriveArtistNameFromSlug(slug);
  if (!isPlausibleArtistName(derivedName)) {
    return null;
  }

  const [wikipedia, musicBrainz] = await Promise.all([
    fetchWikipediaSource(derivedName),
    fetchMusicBrainzSource(derivedName),
  ]);

  const trustedSources = [wikipedia, musicBrainz].filter((item): item is ExternalSource => Boolean(item));
  if (!hasTrustedExternalSource(trustedSources)) {
    return null;
  }

  const musicBrainzName = musicBrainz ? trimText(musicBrainz.title.replace(/^MusicBrainz:\s*/i, "")) : "";
  const wikipediaName = wikipedia ? trimText(wikipedia.title.replace(/^Wikipedia:\s*/i, "")) : "";
  const verifiedName = musicBrainzName || wikipediaName || derivedName;
  const verifiedSlug = slugifyArtistName(verifiedName);

  if (!verifiedSlug || verifiedSlug !== slug) {
    return null;
  }

  return {
    artistName: verifiedName,
    slug: verifiedSlug,
    country: null,
    genre: "Rock / Metal",
    sources: trustedSources.slice(0, 2).map((source) => ({
      title: source.title,
      url: source.url,
    })),
  };
}

/**
 * Returns true if at least one source comes from Wikipedia, MusicBrainz, or has
 * substantive DuckDuckGo abstract content — meaning we have enough external data
 * to generate a non-hallucinated wiki.
 */
function hasTrustedExternalSource(sources: ExternalSource[]) {
  if (sources.length === 0) {
    return false;
  }

  const hasWikipedia = sources.some((s) => s.title.startsWith("Wikipedia:"));
  const hasMusicBrainz = sources.some((s) => s.title.startsWith("MusicBrainz:"));
  
  if (hasWikipedia || hasMusicBrainz) {
    return true;
  }

  // DuckDuckGo with a substantial snippet is also a valid source
  const hasDuckDuckGo = sources.some(
    (s) => s.title.startsWith("DuckDuckGo:") || (s.snippet && s.snippet.length >= 80),
  );

  return hasDuckDuckGo;
}

async function generateWikiDocument(artistName: string, slug: string): Promise<ArtistWikiDocument> {
  if (!isPlausibleArtistName(artistName)) {
    throw new Error("WIKI_ARTIST_NAME_REJECTED");
  }

  const sources = await collectSources(artistName);

  if (!hasTrustedExternalSource(sources)) {
    throw new Error("WIKI_TRUSTED_SOURCE_REQUIRED");
  }

  const sourceDigest = sources.length > 0
    ? sources
      .map((source, index) => `${index + 1}. ${source.title}\nURL: ${source.url}\nNotes: ${source.snippet}`)
      .join("\n\n")
    : "No external source snippets were available at generation time.";

  const systemPrompt = [
    "You are writing a structured artist wiki for a rock/metal platform.",
    "Use only the supplied source notes and clearly cautious inferences.",
    "If uncertain, explicitly say unknown rather than inventing facts.",
    "Return strict JSON with this exact structure:",
    "{",
    '  "sections": {',
    '    "overview": "...",',
    '    "formationAndBackstory": "...",',
    '    "styleAndInfluences": "...",',
    '    "members": { "current": ["..."], "former": ["..."], "notes": "..." },',
    '    "discography": {',
    '      "studioAlbums": ["..."] ,',
    '      "liveAlbums": ["..."],',
    '      "epsAndCompilations": ["..."],',
    '      "notableTracks": ["..."]',
    "    },",
    '    "legacyAndNotes": "...",',
    '    "futureEnhancements": {',
    '      "wallpapers": "...",',
    '      "merchandise": "..."',
    "    }",
    "  },",
    '  "images": [{ "url": "https://...", "title": "...", "sourceUrl": "https://..." }],',
    '  "sources": [{ "title": "...", "url": "..." }]',
    "}",
  ].join("\n");

  const userPrompt = [
    `Artist: ${artistName}`,
    "Audience: fans looking for concise but informative context.",
    "Tone: factual, neutral, no hype, no fan-fiction.",
    "Limit each narrative section to 2-5 short paragraphs.",
    "Discography lists should prioritise major notable releases; use year prefixes when known.",
    "Source notes:",
    sourceDigest,
  ].join("\n\n");

  const messages: LlmMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  let model = "fallback/offline";
  let parsedPayload: unknown = null;

  if (apiKey) {
    const modelsToTry = ["deepseek-v4-flash"];

    for (const candidateModel of modelsToTry) {
      try {
        const result = await llmChatCompletion({
            model: candidateModel,
            temperature: 0.2,
            messages,
        });

        if (!result) {
          continue;
        }

        const content = result?.choices?.[0]?.message?.content;

        if (!content) {
          continue;
        }

        const jsonText = extractFirstJsonObject(content);

        if (!jsonText) {
          continue;
        }

        parsedPayload = JSON.parse(jsonText);
        model = candidateModel;
        break;
      } catch {
        // Fall through to next candidate model.
      }
    }
  }

  return sanitizeWikiDocument(artistName, slug, model, parsedPayload, sources);
}

// ─── Cache layer ────────────────────────────────────────────────────────────

function getWikiCacheFile(slug: string) {
  return path.join(WIKI_CACHE_DIR, `${slug}.json`);
}

async function readCachedWiki(slug: string): Promise<ArtistWikiDocument | null> {
  try {
    const raw = await readFile(getWikiCacheFile(slug), "utf-8");
    const parsed = JSON.parse(raw) as ArtistWikiDocument;

    if (!parsed || parsed.version !== WIKI_CACHE_VERSION) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

async function writeCachedWiki(slug: string, wiki: ArtistWikiDocument) {
  await mkdir(WIKI_CACHE_DIR, { recursive: true });

  const finalPath = getWikiCacheFile(slug);
  const tempPath = `${finalPath}.tmp`;
  await writeFile(tempPath, JSON.stringify(wiki, null, 2), "utf-8");
  await rename(tempPath, finalPath);
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Gets or creates an artist wiki. Returns null only when:
 * - Artist name is not plausible
 * - No slug can be derived
 * - Generation is disabled AND no cache exists
 *
 * Never returns null for generation errors — instead throws so callers can
 * handle the retry case.
 */
export async function getOrCreateArtistWiki(artistName: string, slugHint?: string): Promise<ArtistWikiDocument | null> {
  const trimmedSlugHint = slugHint?.trim();
  const slug = trimmedSlugHint || slugifyArtistName(artistName);

  if (!slug) {
    return null;
  }

  if (!isPlausibleArtistName(artistName)) {
    return null;
  }

  const cached = await readCachedWiki(slug);

  if (cached) {
    return cached;
  }

  if (!ENABLE_ARTIST_WIKI_GENERATION) {
    return null;
  }

  // Throw on generation failure so the caller can present a retry UI
  const generated = await generateWikiDocument(artistName, slug);
  await writeCachedWiki(slug, generated);
  return generated;
}

/**
 * Generates a wiki for the given artist, caching the result.
 * Throws on failure so the API route and client can handle retries.
 */
export async function generateAndCacheWiki(artistName: string, slugHint?: string): Promise<ArtistWikiDocument> {
  const slug = slugHint?.trim() || slugifyArtistName(artistName);

  if (!slug) {
    throw new Error("WIKI_INVALID_SLUG");
  }

  if (!isPlausibleArtistName(artistName)) {
    throw new Error("WIKI_ARTIST_NAME_REJECTED");
  }

  // Check cache first
  const cached = await readCachedWiki(slug);
  if (cached) {
    return cached;
  }

  if (!ENABLE_ARTIST_WIKI_GENERATION) {
    throw new Error("WIKI_GENERATION_DISABLED");
  }

  const generated = await generateWikiDocument(artistName, slug);
  await writeCachedWiki(slug, generated);
  return generated;
}

/**
 * Reads a cached wiki entry. Does NOT attempt generation.
 * Used by the page's server component for the fast path.
 */
export async function getCachedWikiOnly(artistName: string, slugHint?: string): Promise<ArtistWikiDocument | null> {
  const slug = slugHint?.trim() || slugifyArtistName(artistName);

  if (!slug || !isPlausibleArtistName(artistName)) {
    return null;
  }

  return readCachedWiki(slug);
}

/**
 * Checks whether generation is enabled in the current environment.
 */
export function isWikiGenerationEnabled() {
  return ENABLE_ARTIST_WIKI_GENERATION;
}

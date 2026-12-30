import { clearCatalogVideoCaches } from "@/lib/catalog-data";
import { clearCurrentVideoRouteCaches } from "@/lib/current-video-cache";
import { readPositiveIntEnv } from "@/lib/number-utils";

const APPROVAL_REBUILD_DEBOUNCE_MS = readPositiveIntEnv(
  "CATALOG_APPROVAL_REBUILD_DEBOUNCE_MS",
  180_000,
  5_000,
  180_000,
);

let pendingCatalogVisibilityInvalidationTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleCatalogVisibilityInvalidation(reason = "approval-mutation") {
  void reason;

  if (pendingCatalogVisibilityInvalidationTimer !== null) {
    clearTimeout(pendingCatalogVisibilityInvalidationTimer);
  }

  pendingCatalogVisibilityInvalidationTimer = setTimeout(() => {
    pendingCatalogVisibilityInvalidationTimer = null;
    clearCatalogVideoCaches();
    clearCurrentVideoRouteCaches();
  }, APPROVAL_REBUILD_DEBOUNCE_MS);
}

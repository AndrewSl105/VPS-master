import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const KEY = "panel.chunk-reload-at";

/** True for "the JS chunk for this page is gone" errors (typical right after a panel update). */
export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /dynamically imported module|Failed to fetch dynamically imported|Importing a module script failed|error loading dynamically|ChunkLoadError|Unable to preload CSS/i.test(msg);
}

function recentlyReloaded(): boolean {
  try {
    return Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) < 30_000;
  } catch {
    return true; // no storage: never loop
  }
}

/** Reload once to pick up the new build; returns false if we already tried recently. */
export function reloadForNewVersion(): boolean {
  if (recentlyReloaded()) return false;
  try {
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    /* ignore */
  }
  window.location.reload();
  return true;
}

/**
 * React.lazy for a named export, with recovery: if the chunk no longer exists (the panel was
 * updated while this tab was open), reload the page once instead of crashing.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- same constraint as React's own lazy()
type AnyComponent = ComponentType<any>;

export function lazyNamed<M extends Record<K, AnyComponent>, K extends keyof M>(factory: () => Promise<M>, name: K): LazyExoticComponent<M[K]> {
  return lazy(() =>
    factory().then(
      (m) => ({ default: m[name] }),
      (err: unknown) => {
        if (isChunkLoadError(err) && reloadForNewVersion()) return new Promise<never>(() => {});
        throw err;
      },
    ),
  );
}

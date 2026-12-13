import { api } from "./tauri";

const MAX_EPUB_ASSET_CACHE = 96;
interface EpubAssetEntry { url: string; refs: number; epoch: number; docId: string; docGen: number }
const epubAssetUrlCache = new Map<string, EpubAssetEntry>();
const epubAssetInFlight = new Map<string, Promise<EpubAssetEntry>>();
const epubAssetPending = new Map<string, number>();
const docEpochs = new Map<string, number>();
let epubAssetEpoch = 0;

/** Invalidate cached EPUB blob URLs after restore, DB switch, or document deletion. */
export function invalidateEpubAssetCache(documentId?: string) {
  if (documentId) {
    docEpochs.set(documentId, (docEpochs.get(documentId) ?? 0) + 1);
    for (const key of epubAssetInFlight.keys()) {
      if (key.includes("\0" + documentId + "\0")) epubAssetInFlight.delete(key);
    }
    for (const [key, entry] of epubAssetUrlCache) {
      if (entry.docId !== documentId) continue;
      epubAssetUrlCache.delete(key);
      if (entry.refs === 0) URL.revokeObjectURL(entry.url);
    }
    return;
  }
  epubAssetEpoch++;
  docEpochs.clear();
  epubAssetInFlight.clear();
  for (const [key, entry] of epubAssetUrlCache) {
    epubAssetUrlCache.delete(key);
    if (entry.refs === 0) URL.revokeObjectURL(entry.url);
  }
}

function isCurrentEntry(entry: EpubAssetEntry): boolean {
  return entry.epoch === epubAssetEpoch && entry.docGen === (docEpochs.get(entry.docId) ?? 0);
}

function evictIdleEpubAssets(protectedKey?: string) {
  if (epubAssetUrlCache.size <= MAX_EPUB_ASSET_CACHE) return;
  for (const [key, entry] of epubAssetUrlCache) {
    if (epubAssetUrlCache.size <= MAX_EPUB_ASSET_CACHE) break;
    if (key === protectedKey || epubAssetInFlight.has(key) || (epubAssetPending.get(key) ?? 0) > 0) continue;
    if (entry.refs === 0) {
      epubAssetUrlCache.delete(key);
      URL.revokeObjectURL(entry.url);
    }
  }
}

export async function acquireEpubAssetUrl(
  dbPath: string,
  documentId: string,
  assetPath: string,
): Promise<{ url: string; release: () => void }> {
  const epoch = epubAssetEpoch;
  const docGen = docEpochs.get(documentId) ?? 0;
  const key = epoch + "\0" + docGen + "\0" + dbPath + "\0" + documentId + "\0" + assetPath;
  let entry = epubAssetUrlCache.get(key);
  if (entry) {
    epubAssetUrlCache.delete(key);
    epubAssetUrlCache.set(key, entry);
    entry.refs++;
  } else {
    epubAssetPending.set(key, (epubAssetPending.get(key) ?? 0) + 1);
    try {
      let req = epubAssetInFlight.get(key);
      if (!req) {
        req = api.getEpubAssetBlob(documentId, assetPath).then(blob => {
          const created: EpubAssetEntry = { url: URL.createObjectURL(blob), refs: 0, epoch, docId: documentId, docGen };
          if (isCurrentEntry(created)) {
            epubAssetUrlCache.set(key, created);
          }
          return created;
        }).finally(() => {
          epubAssetInFlight.delete(key);
        });
        epubAssetInFlight.set(key, req);
      }
      entry = await req;
      if (isCurrentEntry(entry) && epubAssetUrlCache.get(key) !== entry) {
        epubAssetUrlCache.set(key, entry);
      }
      entry.refs++;
    } finally {
      const remaining = (epubAssetPending.get(key) ?? 1) - 1;
      if (remaining > 0) epubAssetPending.set(key, remaining);
      else epubAssetPending.delete(key);
    }
    evictIdleEpubAssets(key);
  }
  let released = false;
  const leased = entry;
  return {
    url: leased.url,
    release: () => {
      if (released) return;
      released = true;
      leased.refs = Math.max(0, leased.refs - 1);
      if (leased.refs === 0) {
        if (epubAssetUrlCache.get(key) !== leased || !isCurrentEntry(leased)) {
          if (epubAssetUrlCache.get(key) === leased) epubAssetUrlCache.delete(key);
          URL.revokeObjectURL(leased.url);
        } else {
          evictIdleEpubAssets();
        }
      }
    },
  };
}

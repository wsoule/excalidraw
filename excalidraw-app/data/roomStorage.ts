import { arrayToMap } from "@excalidraw/common";
import { reconcileElements } from "@excalidraw/excalidraw";
import {
  decryptData,
  encryptData,
} from "@excalidraw/excalidraw/data/encryption";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";

import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type {
  ExcalidrawElement,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type { AppState } from "@excalidraw/excalidraw/types";

import { getSyncableElements } from ".";

import type { SyncableExcalidrawElement } from ".";

/**
 * Collaboration rooms stored on our own server (see /room-server), instead of
 * a Firestore document, which is capped at ~1 MB: the scene is compressed,
 * encrypted with the room key, and saved as one blob with a version for
 * compare-and-set.
 */

/** e.g. https://collab.example.com/api — unset: rooms are kept in Firebase */
export const ROOM_STORAGE_URL: string | null =
  import.meta.env.VITE_APP_ROOM_STORAGE_URL || null;

// blob: [format][flags][iv (12)][ciphertext]
const FORMAT = 1;
const FLAG_GZIP = 1;
const IV_LENGTH = 12;
// somebody else's save succeeds each time ours is rejected, so with many people
// saving at once this can take a while
const MAX_SAVE_ATTEMPTS = 20;
const CONFLICT_BACKOFF_MS = 1000;

const canCompress = () =>
  typeof CompressionStream !== "undefined" &&
  typeof DecompressionStream !== "undefined";

const pipeThrough = async (
  data: Uint8Array<ArrayBuffer>,
  stream: CompressionStream | DecompressionStream,
) =>
  new Uint8Array(
    await new Response(
      new Response(data).body!.pipeThrough(stream),
    ).arrayBuffer(),
  );

export const encodeRoomScene = async (
  elements: readonly ExcalidrawElement[],
  roomKey: string,
): Promise<Uint8Array<ArrayBuffer>> => {
  let data = new TextEncoder().encode(JSON.stringify(elements));
  let flags = 0;
  if (canCompress()) {
    data = await pipeThrough(data, new CompressionStream("gzip"));
    flags |= FLAG_GZIP;
  }
  const { encryptedBuffer, iv } = await encryptData(roomKey, data);
  const blob = new Uint8Array(2 + IV_LENGTH + encryptedBuffer.byteLength);
  blob[0] = FORMAT;
  blob[1] = flags;
  blob.set(iv, 2);
  blob.set(new Uint8Array(encryptedBuffer), 2 + IV_LENGTH);
  return blob;
};

export const decodeRoomScene = async (
  blob: Uint8Array<ArrayBuffer>,
  roomKey: string,
): Promise<readonly ExcalidrawElement[]> => {
  if (blob[0] !== FORMAT) {
    throw new Error("Unknown room scene format");
  }
  const flags = blob[1];
  const iv = blob.slice(2, 2 + IV_LENGTH);
  const ciphertext = blob.slice(2 + IV_LENGTH);
  let data = new Uint8Array(await decryptData(iv, ciphertext, roomKey));
  if (flags & FLAG_GZIP) {
    data = await pipeThrough(data, new DecompressionStream("gzip"));
  }
  return JSON.parse(new TextDecoder().decode(data));
};

const sceneUrl = (roomId: string) =>
  `${ROOM_STORAGE_URL!.replace(/\/$/, "")}/rooms/${encodeURIComponent(
    roomId,
  )}/scene`;

/** [id, version, versionNonce, isDeleted, content hash] of a stored element */
type StoredVersion = [string, number, number, boolean, number];

/**
 * Sent to the room after a save, so the others know they needn't save too.
 * `elements` is everything that changed in the store from version `base` to
 * `version`.
 */
export type RoomSceneSaved = {
  base: number;
  version: number;
  elements: readonly StoredVersion[];
};

type StoredRoomScene = {
  version: number;
  elements: readonly SyncableExcalidrawElement[];
  /**
   * what the store holds at `version`. May be ahead of `elements` when
   * another client told us about its save (see `confirmRoomSceneSaved`)
   */
  versions: Map<string, StoredVersion>;
  /** newest version heard of; above `version`: we missed a save */
  latestVersion: number;
};

/** 53-bit hash (cyrb53) of everything but the version */
const hashContent = (element: ExcalidrawElement) => {
  const { version, versionNonce, updated, ...content } = element;
  const string = JSON.stringify(
    Object.entries(content)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < string.length; i++) {
    const code = string.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
};

const toStoredVersions = (elements: readonly ExcalidrawElement[]) =>
  new Map(
    elements.map((el): [string, StoredVersion] => [
      el.id,
      [el.id, el.version, el.versionNonce, el.isDeleted, hashContent(el)],
    ]),
  );

/** whether `b` is the same as `a` or wins over it in `reconcileElements` */
const isSameOrNewer = (
  b: Pick<ExcalidrawElement, "version" | "versionNonce">,
  a: Pick<ExcalidrawElement, "version" | "versionNonce">,
) =>
  a.version < b.version ||
  (a.version === b.version && a.versionNonce >= b.versionNonce);

const toVersion = ([, version, versionNonce]: StoredVersion) => ({
  version,
  versionNonce,
});

/**
 * Whether `element` and `stored` only differ in version. When two people
 * change an element at once, everyone who gets the winning change gives it
 * a new version of their own (see `bumpElementVersions`): not worth saving,
 * and saving it would make the others do the same, over and over.
 */
const isSameContent = (element: ExcalidrawElement, stored: StoredVersion) =>
  // one deletion is as good as another
  (element.isDeleted && stored[3]) || hashContent(element) === stored[4];

/** whether the store needs none of `elements` */
const isEveryStored = (
  elements: readonly ExcalidrawElement[],
  versions: Map<string, StoredVersion>,
) =>
  elements.every((element) => {
    const stored = versions.get(element.id);
    return (
      !!stored &&
      (isSameOrNewer(toVersion(stored), element) ||
        isSameContent(element, stored))
    );
  });

/** `null` if the room was never saved here */
export const fetchRoomScene = async (
  roomId: string,
  roomKey: string,
): Promise<StoredRoomScene | null> => {
  const response = await fetch(sceneUrl(roomId), { cache: "no-store" });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Couldn't load the room (${response.status})`);
  }
  const version = Number(response.headers.get("X-Version"));
  const storedElements = await decodeRoomScene(
    new Uint8Array(await response.arrayBuffer()),
    roomKey,
  );
  // (before restoring, which can bump versions)
  const storedVersions = toStoredVersions(storedElements);
  const elements = getSyncableElements(
    restoreElements(storedElements, null, { deleteInvisibleElements: true }),
  );
  const versions = new Map<string, StoredVersion>();
  for (const { id } of elements) {
    const storedVersion = storedVersions.get(id);
    if (storedVersion) {
      versions.set(id, storedVersion);
    }
  }
  return { version, elements, versions, latestVersion: version };
};

// what this client last read or wrote, per room
const knownScenes = new Map<string, StoredRoomScene>();

/**
 * Whether the store has all of `elements`, as far as this client knows.
 * `null` if it hasn't read or saved the room yet.
 */
export const isRoomSceneSaved = (
  roomId: string,
  elements: readonly ExcalidrawElement[],
): boolean | null => {
  const known = knownScenes.get(roomId);
  if (!known) {
    return null;
  }
  return known.version > 0 && isEveryStored(elements, known.versions);
};

/** Whether the store has changes that never reached `elements` */
export const isBehindRoomScene = (
  roomId: string,
  elements: readonly ExcalidrawElement[],
): boolean => {
  const known = knownScenes.get(roomId);
  if (!known) {
    return false;
  }
  if (known.latestVersion > known.version) {
    return true;
  }
  const elementsMap = arrayToMap(elements);
  return [...known.versions].some(([id, stored]) => {
    const element = elementsMap.get(id);
    return element
      ? !isSameOrNewer(element, toVersion(stored)) &&
          !isSameContent(element, stored)
      : // (deletions are dropped after a while)
        !stored[3];
  });
};

/** another client in the room saved it */
export const confirmRoomSceneSaved = (
  roomId: string,
  { base, version, elements }: RoomSceneSaved,
) => {
  const known = knownScenes.get(roomId);
  if (!known) {
    return;
  }
  for (const stored of elements) {
    const [id] = stored;
    const previous = known.versions.get(id);
    if (!previous || !isSameOrNewer(toVersion(previous), toVersion(stored))) {
      known.versions.set(id, stored);
    }
  }
  if (base <= known.version && version > known.version) {
    known.version = version;
  }
  known.latestVersion = Math.max(known.latestVersion, version);
};

/**
 * Makes sure the store has all of `elements`, merged with whatever others
 * saved meanwhile. Uploads only if the store lacks something.
 *
 * @param getLegacyScene the room as stored before (Firebase), merged in on
 *   the first save here so nothing is lost when a room moves over
 * @param opts.refetch look at the store first, as someone else may have saved
 * @param opts.onSaved gets what changed in the store, to tell the others
 * @returns the elements as stored
 */
export const saveRoomScene = async (
  roomId: string,
  roomKey: string,
  elements: readonly SyncableExcalidrawElement[],
  getLegacyScene: () => Promise<readonly SyncableExcalidrawElement[] | null>,
  opts?: { refetch?: boolean; onSaved?: (saved: RoomSceneSaved) => void },
): Promise<readonly SyncableExcalidrawElement[]> => {
  // the store as we first knew it, to tell the others what changed since
  const base: { current?: Pick<StoredRoomScene, "version" | "versions"> } = {};
  const setBase = ({ version, versions }: StoredRoomScene) => {
    base.current ??= { version, versions: new Map(versions) };
  };

  const refetch = async () => {
    const before = knownScenes.get(roomId)?.latestVersion ?? 0;
    let fetched = await fetchRoomScene(roomId, roomKey);
    if (!fetched) {
      const legacy = await getLegacyScene().catch(() => null);
      fetched = {
        version: 0,
        elements: legacy ?? [],
        versions: new Map(),
        latestVersion: 0,
      };
    }
    const current = knownScenes.get(roomId);
    if (current && current.latestVersion > before) {
      // heard of another save while fetching
      if (current.version > fetched.version) {
        return current;
      }
      fetched.latestVersion = Math.max(fetched.version, current.latestVersion);
    }
    knownScenes.set(roomId, fetched);
    setBase(fetched);
    return fetched;
  };

  const finish = (
    scene: StoredRoomScene,
    stored: readonly SyncableExcalidrawElement[],
  ) => {
    if (base.current && scene.version > base.current.version) {
      const { version: baseVersion, versions: baseVersions } = base.current;
      opts?.onSaved?.({
        base: baseVersion,
        version: scene.version,
        elements: [...scene.versions.values()].filter(
          ([id, version, nonce]) => {
            const previous = baseVersions.get(id);
            return previous?.[1] !== version || previous[2] !== nonce;
          },
        ),
      });
    }
    return stored;
  };

  let known = knownScenes.get(roomId);
  if (known && known.latestVersion === known.version) {
    setBase(known);
  }
  let isStale = !known || !!opts?.refetch;

  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
    if (!known || isStale || known.latestVersion > known.version) {
      known = await refetch();
    }

    const merge = (scene: StoredRoomScene) =>
      // no app state: what's being edited here mustn't replace newer changes
      // in the store. (It's saved once it changes.)
      // (copies, as reconciling mutates elements to repair their order)
      reconcileElements(
        elements.map((element) => ({ ...element })),
        scene.elements.map((element) => ({
          ...element,
        })) as readonly OrderedExcalidrawElement[] as readonly RemoteExcalidrawElement[],
        {} as AppState,
      );
    let merged = merge(known);
    const mergedMap = arrayToMap(merged);
    const hasAllStored = [...known.versions.values()].every((stored) => {
      const element = mergedMap.get(stored[0]);
      return !!element && isSameOrNewer(element, toVersion(stored));
    });
    if (!hasAllStored) {
      // someone saved changes that never reached us
      known = await refetch();
      merged = merge(known);
    }
    const reconciled = getSyncableElements(merged);

    if (known.version > 0 && isEveryStored(elements, known.versions)) {
      return finish(known, reconciled);
    }

    const { version: ifVersion } = known;
    const versions = toStoredVersions(reconciled);
    const response = await fetch(sceneUrl(roomId), {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-If-Version": String(ifVersion),
      },
      body: await encodeRoomScene(reconciled, roomKey),
    });

    if (response.ok) {
      const { version } = await response.json();
      const saved: StoredRoomScene = {
        version,
        elements: reconciled,
        versions,
        latestVersion: version,
      };
      const current = knownScenes.get(roomId);
      if (!current || current.version < version) {
        saved.latestVersion = Math.max(version, current?.latestVersion ?? 0);
        knownScenes.set(roomId, saved);
      }
      return finish(saved, reconciled);
    }
    if (response.status !== 409) {
      throw new Error(
        response.status === 413
          ? "The scene is larger than the collaboration server allows"
          : `Couldn't save the room (${response.status})`,
      );
    }
    // someone saved first: merge their version and try again, unless they
    // told us about it already
    const { version: storeVersion } = await response
      .json()
      .catch(() => ({ version: null }));
    known = knownScenes.get(roomId);
    isStale = known?.version !== storeVersion;
    if (attempt > 0) {
      const versionBefore = known?.version;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.random() * CONFLICT_BACKOFF_MS),
      );
      known = knownScenes.get(roomId);
      isStale = isStale && known?.version === versionBefore;
    }
  }
  throw new Error("Couldn't save the room: too many conflicting saves");
};

/** for loading: also remembers the version, for the next save */
export const loadRoomScene = async (roomId: string, roomKey: string) => {
  const stored = await fetchRoomScene(roomId, roomKey);
  if (stored) {
    knownScenes.set(roomId, stored);
  }
  return stored?.elements ?? null;
};

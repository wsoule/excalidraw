import { hashString } from "@excalidraw/element";

import type { OrderedExcalidrawElement } from "@excalidraw/element/types";

/**
 * Finding out what two copies of a scene disagree on, without sending either.
 * A digest has a number per group of elements; groups whose numbers differ
 * hold an element that one side is missing, or has in another version.
 */
export type SceneDigest = readonly number[];

type VersionedElement = Pick<
  OrderedExcalidrawElement,
  "id" | "version" | "versionNonce"
>;

const DIGEST_GROUPS = 256;

const getGroup = (element: VersionedElement) =>
  hashString(element.id) % DIGEST_GROUPS;

export const getSceneDigest = (
  elements: readonly VersionedElement[],
): SceneDigest => {
  const digest: number[] = new Array(DIGEST_GROUPS).fill(0);
  for (const element of elements) {
    const group = getGroup(element);
    // a sum, so that it doesn't depend on the order
    digest[group] =
      (digest[group] +
        hashString(
          `${element.id}:${element.version}:${element.versionNonce}`,
        )) >>>
      0;
  }
  return digest;
};

export const getDifferingGroups = (a: SceneDigest, b: SceneDigest) => {
  const groups = new Set<number>();
  for (let group = 0; group < DIGEST_GROUPS; group++) {
    if (a[group] !== b[group]) {
      groups.add(group);
    }
  }
  return groups;
};

export const filterByGroups = <T extends VersionedElement>(
  elements: readonly T[],
  groups: ReadonlySet<number>,
) => elements.filter((element) => groups.has(getGroup(element)));

/**
 * The elements that whoever has `known` is missing, or has an older version
 * of (by the same rule as `reconcileElements`).
 */
export const getNewerElements = <T extends VersionedElement>(
  elements: readonly T[],
  known: readonly VersionedElement[],
) => {
  const knownElements = new Map(known.map((element) => [element.id, element]));
  return elements.filter((element) => {
    const other = knownElements.get(element.id);
    return (
      !other ||
      element.version > other.version ||
      (element.version === other.version &&
        element.versionNonce < other.versionNonce)
    );
  });
};

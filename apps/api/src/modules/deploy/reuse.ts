import { createHash } from "node:crypto";
import { COMPOSE_SERVICE_LABEL } from "../../lib/docker";

/** The bits of `docker ps` output this module needs (a subset of dockerode's ContainerInfo). */
export interface ServiceContainer {
  Image: string; // the ref the container was created from, e.g. "app-server:1a2b3c4"
  ImageID: string;
  State: string;
  Labels?: Record<string, string>;
}

/** The bits of `docker image inspect` that define what a container runs. */
export interface ImageContent {
  RootFS?: { Layers?: string[] };
  Config?: unknown;
}

/**
 * Content fingerprint of an image: its layer diff IDs and runtime config. Not the image ID — with the
 * containerd image store the ID is the manifest-list digest, which includes the build's provenance
 * attestation and so changes on every build even when every layer came from cache.
 */
export function imageFingerprint(img: ImageContent): string {
  return createHash("sha256")
    .update(JSON.stringify({ layers: img.RootFS?.Layers ?? [], config: img.Config ?? null }))
    .digest("hex");
}

/**
 * The image ref a service's running container already uses, when the freshly built image has the same
 * content. Pinning the service to that same ref again keeps compose's config hash unchanged, so `up`
 * leaves the container alone instead of recreating it.
 *
 * Returns null when the service has no running container, when its running containers disagree,
 * when the ref isn't a panel snapshot tag, or when the build produced different content: the service
 * then gets a new snapshot tag.
 */
export function reusableRef(
  containers: ServiceContainer[],
  service: string,
  sameAsBuilt: (imageId: string) => boolean,
  snapshotPrefix: string,
): string | null {
  const running = containers.filter((c) => c.Labels?.[COMPOSE_SERVICE_LABEL] === service && c.State === "running");
  if (!running.length) return null;
  const refs = new Set(running.map((c) => c.Image));
  if (refs.size !== 1) return null;
  const ref = running[0]!.Image;
  // Only reuse the panel's own snapshot tags; anything else (a mutable tag, a manual run) gets a fresh one.
  if (!ref.startsWith(snapshotPrefix) || !/^[0-9a-f]{7}$/.test(ref.slice(snapshotPrefix.length))) return null;
  return running.every((c) => sameAsBuilt(c.ImageID)) ? ref : null;
}

import type { RenderedRef } from "@browser-skill/vom";
import type { TargetDescriptorV3 } from "@/transport/types";
import type { CaptureTargetDescriptor } from "../describe-target";
import type { IndexedObservationNode, RegisteredObservation } from "./observation-capture";
import type { TargetGeometry, TargetMatchHint } from "./types";

const MATCH_TOLERANCE_PX = 2;

function close(a: number, b: number): boolean {
  return Math.abs(a - b) <= MATCH_TOLERANCE_PX;
}

function rectMatches(a: TargetGeometry["rect"], b: TargetGeometry["rect"]): boolean {
  return close(a.x, b.x) && close(a.y, b.y) && close(a.w, b.w) && close(a.h, b.h);
}

function candidateMatches(
  candidate: IndexedObservationNode,
  geometry: TargetGeometry,
  geometrySpace: "top" | "local",
): boolean {
  const rect = geometrySpace === "local" ? candidate.geometry.localRect : candidate.geometry.rect;
  return rect != null && rectMatches(geometry.rect, rect);
}

export function unmatchedTarget(fallback?: CaptureTargetDescriptor): TargetDescriptorV3 {
  return {
    ...(fallback?.role ? { role: fallback.role } : {}),
    ...(fallback?.name ? { name: fallback.name } : {}),
    unmatched: true,
  };
}

function normalized(value: string | undefined): string {
  return value?.replace(/\s+/g, " ").trim().toLowerCase() ?? "";
}

function matchesSemantics(ref: RenderedRef, fallback?: CaptureTargetDescriptor): boolean {
  const role = normalized(fallback?.role);
  const name = normalized(fallback?.name);
  if (!role && !name) return false;
  if (role && normalized(ref.role) !== role) return false;
  if (name && normalized(ref.name) !== name) return false;
  return true;
}

function descriptor(ref: RenderedRef): TargetDescriptorV3 {
  return {
    ref: ref.ref,
    ...(ref.role ? { role: ref.role } : {}),
    ...(ref.name ? { name: ref.name } : {}),
    ...(ref.ctx ? { ctx: ref.ctx } : {}),
  };
}

export function matchObservationTarget(input: {
  observation: RegisteredObservation;
  hint?: TargetMatchHint;
  fallback?: CaptureTargetDescriptor;
}): TargetDescriptorV3 {
  if (input.hint?.frameId === null) return unmatchedTarget(input.fallback);
  const frameId = input.hint?.frameId ?? input.observation.rootFrameId;
  const geometry = input.hint?.geometry;
  if (geometry) {
    const candidates = input.observation.index
      .candidates(frameId, geometry.tag)
      .filter((candidate) => candidate.ref);
    const matches = candidates.filter((candidate) =>
      candidateMatches(candidate, geometry, input.hint?.geometrySpace ?? "top"),
    );
    if (matches.length === 1) {
      const [only] = matches;
      // The observation can predate the click: a filter typed just before it, or a scroll
      // by whole rows, puts another element where the target sat. When the rect match
      // carries a different name and exactly one other ref carries the captured role and
      // name, that ref is the target. Without such a ref, names from the two naming
      // paths can differ for the same element, so the rect match stands.
      if (!matchesSemantics(only!.ref!, input.fallback)) {
        const named = candidates.filter(
          (candidate) => candidate.ref && matchesSemantics(candidate.ref, input.fallback),
        );
        if (named.length === 1 && named[0] !== only) return descriptor(named[0]!.ref!);
      }
      return descriptor(only!.ref!);
    }
    // No rect matches once the page has scrolled or the element has changed size since the
    // observation. A name that only one same-tag ref carries still identifies the target.
    const pool = matches.length > 0 ? matches : normalized(input.fallback?.name) ? candidates : [];
    const semanticMatches = pool.filter(
      (candidate) => candidate.ref && matchesSemantics(candidate.ref, input.fallback),
    );
    if (semanticMatches.length === 1) return descriptor(semanticMatches[0]!.ref!);
    return unmatchedTarget(input.fallback);
  }

  const semanticMatches = input.observation.index
    .refs(frameId)
    .filter((ref) => matchesSemantics(ref, input.fallback));
  return semanticMatches.length === 1
    ? descriptor(semanticMatches[0]!)
    : unmatchedTarget(input.fallback);
}

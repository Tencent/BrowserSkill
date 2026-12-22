import { resolveNodeGeometry } from "@/tools/frame-geometry";
import type { Point, ViewportRect } from "@/tools/geometry";
import { type CdpRunner, isRpcError } from "@/tools/shared";
import { pointReachesTarget } from "@/tools/target-hit";
import { ActionCheckError, actionError } from "./action-checks";

const STRICT_POINTER_DRIFT_PX = 2;
/**
 * Maximum hover/animation micro-shift tolerated for zero-offset clicks when the
 * click point still lies strictly inside the target's visible bounds and passes
 * the subsequent `pointReachesTarget` hit test.
 */
const CONTAINED_HOVER_DRIFT_PX = 8;

function pointInsideBounds(point: Point, bounds: ViewportRect | undefined, inset = 1): boolean {
  if (!bounds || bounds.width <= inset * 2 || bounds.height <= inset * 2) return false;
  return (
    point.x >= bounds.x + inset &&
    point.x <= bounds.x + bounds.width - inset &&
    point.y >= bounds.y + inset &&
    point.y <= bounds.y + bounds.height - inset
  );
}

export function pointerTargetValidator(
  cdp: CdpRunner,
): NonNullable<CdpRunner["verifyPointerTarget"]> {
  return async (target, point, offset = { x: 0, y: 0 }) => {
    const { handle } = target;
    const geometry = await resolveNodeGeometry(cdp, handle.tabId, handle);
    if (isRpcError(geometry))
      throw new ActionCheckError(
        actionError(
          "target_moved",
          "The pointer target moved or disappeared; synchronize before clicking",
          "target",
          "The click was not sent. Inspect the target's current position and retry with the same control context, or synchronize for a fresh observation.",
          {
            backend_node_id: handle.backendNodeId,
            expected: point,
            actual: null,
          },
        ),
      );
    const dx = Math.abs(geometry.actionPoint.x + offset.x - point.x);
    const dy = Math.abs(geometry.actionPoint.y + offset.y - point.y);
    const zeroOffset = offset.x === 0 && offset.y === 0;
    const moved =
      dx > STRICT_POINTER_DRIFT_PX || dy > STRICT_POINTER_DRIFT_PX
        ? !(
            zeroOffset &&
            dx <= CONTAINED_HOVER_DRIFT_PX &&
            dy <= CONTAINED_HOVER_DRIFT_PX &&
            pointInsideBounds(point, geometry.topBounds)
          )
        : false;
    if (moved)
      throw new ActionCheckError(
        actionError(
          "target_moved",
          "The pointer target moved or disappeared; synchronize before clicking",
          "target",
          "The click was not sent. Inspect the target's current position and retry with the same control context, or synchronize for a fresh observation.",
          {
            backend_node_id: handle.backendNodeId,
            expected: point,
            actual: geometry.actionPoint,
          },
        ),
      );
    if (!(await pointReachesTarget(cdp, target, point)))
      throw new ActionCheckError(
        actionError(
          "target_covered",
          "The pointer target is covered or unavailable; synchronize before clicking",
          "target",
          "Inspect or dismiss the covering layer before choosing another action.",
          { backend_node_id: handle.backendNodeId, point },
        ),
      );
  };
}

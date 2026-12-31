import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CdpRunner } from "@/tools/shared";

vi.mock("@/tools/frame-geometry", () => ({
  resolveNodeGeometry: vi.fn(),
}));
vi.mock("@/tools/target-hit", () => ({
  pointReachesTarget: vi.fn(),
}));

import { resolveNodeGeometry } from "@/tools/frame-geometry";
import { pointReachesTarget } from "@/tools/target-hit";
import { ActionCheckError } from "./action-checks";
import { pointerTargetValidator } from "./pointer-target";

const cdp = {} as CdpRunner;
const target = {
  handle: { tabId: 7, frameId: "0", loaderId: "L1", backendNodeId: 1050403 },
};

describe("pointerTargetValidator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(pointReachesTarget).mockResolvedValue(true);
  });

  it("allows minor hover micro-shift (5px) when click point stays strictly inside target bounds and still hits target", async () => {
    vi.mocked(resolveNodeGeometry).mockResolvedValue({
      topViewport: { width: 1024, height: 768, scrollX: 0, scrollY: 0, cssToDip: 1 },
      topVisibleRegions: [],
      topBounds: { x: 420, y: 500, width: 108, height: 30 },
      actionPoint: { x: 474, y: 515 },
      targetActionPoint: { x: 474, y: 515 },
    });

    await expect(pointerTargetValidator(cdp)(target, { x: 474, y: 520 })).resolves.toBeUndefined();
    expect(pointReachesTarget).toHaveBeenCalledWith(cdp, target, { x: 474, y: 520 });
  });

  it("rejects minor shift when click point falls outside target bounds", async () => {
    vi.mocked(resolveNodeGeometry).mockResolvedValue({
      topViewport: { width: 1024, height: 768, scrollX: 0, scrollY: 0, cssToDip: 1 },
      topVisibleRegions: [],
      topBounds: { x: 468, y: 510, width: 12, height: 10 },
      actionPoint: { x: 474, y: 515 },
      targetActionPoint: { x: 474, y: 515 },
    });

    await expect(pointerTargetValidator(cdp)(target, { x: 474, y: 520 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ActionCheckError &&
        err.rpcError.data?.reason === "target_moved" &&
        String(err.rpcError.data?.recovery).includes("The action was not sent") &&
        !String(err.rpcError.message).includes("clicking") &&
        !String(err.rpcError.data?.recovery).includes("click"),
    );
  });

  it("rejects large layout shift (>8px) even when click point stays inside a large container", async () => {
    vi.mocked(resolveNodeGeometry).mockResolvedValue({
      topViewport: { width: 1024, height: 768, scrollX: 0, scrollY: 0, cssToDip: 1 },
      topVisibleRegions: [],
      topBounds: { x: 400, y: 460, width: 200, height: 120 },
      actionPoint: { x: 474, y: 505 },
      targetActionPoint: { x: 474, y: 505 },
    });

    await expect(pointerTargetValidator(cdp)(target, { x: 474, y: 520 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ActionCheckError && err.rpcError.data?.reason === "target_moved",
    );
  });

  it("keeps strict 2px drift limit when a non-zero offset is supplied", async () => {
    vi.mocked(resolveNodeGeometry).mockResolvedValue({
      topViewport: { width: 1024, height: 768, scrollX: 0, scrollY: 0, cssToDip: 1 },
      topVisibleRegions: [],
      topBounds: { x: 400, y: 480, width: 200, height: 80 },
      actionPoint: { x: 474, y: 515 },
      targetActionPoint: { x: 474, y: 515 },
    });

    await expect(
      pointerTargetValidator(cdp)(target, { x: 484, y: 520 }, { x: 10, y: 0 }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ActionCheckError && err.rpcError.data?.reason === "target_moved",
    );
  });

  it("rejects with target_covered when hover shift leaves point inside bounds but covered by another layer", async () => {
    vi.mocked(resolveNodeGeometry).mockResolvedValue({
      topViewport: { width: 1024, height: 768, scrollX: 0, scrollY: 0, cssToDip: 1 },
      topVisibleRegions: [],
      topBounds: { x: 420, y: 500, width: 108, height: 30 },
      actionPoint: { x: 474, y: 515 },
      targetActionPoint: { x: 474, y: 515 },
    });
    vi.mocked(pointReachesTarget).mockResolvedValue(false);

    await expect(pointerTargetValidator(cdp)(target, { x: 474, y: 520 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ActionCheckError && err.rpcError.data?.reason === "target_covered",
    );
  });
});

import type { CdpFrame, CdpFrameGraph } from "@/browser-driver/frame-graph";
import type { CdpRunner } from "@/tools/shared";

export type Send = <T = Record<string, unknown>>(
  method: string,
  params?: object,
  sessionId?: string,
) => Promise<T>;

export interface CallRecord {
  method: string;
  params: unknown;
  reply?: unknown;
  error?: string;
}

type FrameTree = { frame: { id: string; url?: string }; childFrames?: FrameTree[] };

/** CdpRunner over a single flattened Chrome page session, recording every call. */
export function chromeRunner(send: Send, sessionId: string, log: CallRecord[]): CdpRunner {
  const local: Send = async (method, params) => {
    const record: CallRecord = { method, params };
    log.push(record);
    try {
      const reply = await send(method, params, sessionId);
      record.reply = reply;
      return reply as never;
    } catch (error) {
      record.error = String(error);
      throw error;
    }
  };
  const graph = async (): Promise<CdpFrameGraph> => {
    const { frameTree } = await local<{ frameTree: FrameTree }>("Page.getFrameTree");
    const frames: CdpFrame[] = [];
    const visit = async (tree: FrameTree, parentFrameId?: string) => {
      const owner = parentFrameId
        ? await local<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: tree.frame.id })
        : undefined;
      frames.push({
        frameId: tree.frame.id,
        parentFrameId,
        target: { tabId: 4 },
        url: tree.frame.url,
        ownerBackendNodeId: owner?.backendNodeId,
      });
      for (const child of tree.childFrames ?? []) await visit(child, tree.frame.id);
    };
    await visit(frameTree);
    return { rootFrameId: frameTree.frame.id, frames };
  };
  return {
    send: (_tabId: number, method: string, params?: object) => local(method, params),
    sendToTarget: (_target: unknown, method: string, params?: object) => local(method, params),
    getAttachmentId: () => sessionId,
    getFrameGraph: graph,
  } as unknown as CdpRunner;
}

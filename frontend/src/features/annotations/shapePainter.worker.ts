import { paintJob, type PaintJob } from "./shapePainting";

const scope = self as unknown as { onmessage: ((e: MessageEvent<PaintJob>) => void) | null; postMessage: (message: unknown, transfer?: Transferable[]) => void };

scope.onmessage = ({ data }) => {
  const picture = paintJob(data);
  scope.postMessage({ id: data.id, picture }, picture ? [picture] : []);
};

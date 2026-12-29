import { transformSlices } from "./line-plan";
import { textJobHandler } from "./text-job";

self.onmessage = textJobHandler(transformSlices, answer => {
  const transfer: Transferable[] = [];
  if (answer.ok) {
    for (const { targets } of answer.result) if (targets) transfer.push(targets.buffer);
  }
  self.postMessage(answer, { transfer });
});

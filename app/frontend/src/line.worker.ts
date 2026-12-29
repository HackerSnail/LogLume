import { transformSlices } from "./line-plan";
import { textJobHandler } from "./text-job";

self.onmessage = textJobHandler(transformSlices, answer => {
  const transfer: Transferable[] = [];
  if (answer.ok) {
    for (const { targets, review } of answer.result) {
      if (targets) transfer.push(targets.buffer);
      if (review) transfer.push(review.different.buffer, review.omitted.buffer);
    }
  }
  self.postMessage(answer, { transfer });
});

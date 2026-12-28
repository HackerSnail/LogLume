import { textJobHandler } from "./text-job";
import { reviewReplacements } from "./replacetools";

self.onmessage = textJobHandler(reviewReplacements, result => self.postMessage(result));

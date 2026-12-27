import { textJobHandler } from "./text-job";
import { planReplacements } from "./replacetools";

self.onmessage = textJobHandler(planReplacements, result => self.postMessage(result));

import { textJobHandler } from "./text-job";
import { captureValues } from "./find-capture";

self.onmessage = textJobHandler(captureValues, result => self.postMessage(result));

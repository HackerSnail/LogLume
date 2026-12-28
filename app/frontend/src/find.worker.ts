import { textJobHandler } from "./text-job";
import { indexMatches } from "./find-index";

self.onmessage = textJobHandler(indexMatches, result => self.postMessage(result));

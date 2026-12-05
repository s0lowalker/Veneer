import type { AttackRequest, HttpResponse } from "../types.js";

export interface RequestContext {
  request: AttackRequest;
  handledOutputs: string[];
  sleepMs: number;
  responded: boolean;
  guardRejections: number;
  resolve: (res: HttpResponse) => void;
}

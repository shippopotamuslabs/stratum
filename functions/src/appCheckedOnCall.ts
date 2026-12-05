/**
 * The one way to declare a Node callable in this codebase.
 *
 * App Check enforcement holds by construction: the factory merges
 * `enforceAppCheck: true` over the caller's options, so no call site can
 * forget the flag or override it off. Per-function options (secrets,
 * timeout, memory, region) pass through unchanged.
 */
import { onCall } from "firebase-functions/v2/https";
import type {
  CallableOptions,
  CallableRequest,
  HttpsFunction,
} from "firebase-functions/v2/https";

type AppCheckedHandler = (request: CallableRequest) => Promise<unknown>;

export function appCheckedOnCall(handler: AppCheckedHandler): HttpsFunction;
export function appCheckedOnCall(
  opts: CallableOptions,
  handler: AppCheckedHandler,
): HttpsFunction;
export function appCheckedOnCall(
  optsOrHandler: CallableOptions | AppCheckedHandler,
  maybeHandler?: AppCheckedHandler,
): HttpsFunction {
  if (typeof optsOrHandler === "function") {
    return onCall({ enforceAppCheck: true }, optsOrHandler);
  }
  return onCall(
    { ...optsOrHandler, enforceAppCheck: true },
    maybeHandler as AppCheckedHandler,
  );
}

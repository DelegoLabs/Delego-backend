import type { IncomingMessage, ServerResponse } from "node:http";
import { generateId } from "@delegolabs/utils";

export interface RequestContext {
  requestId: string;
  startedAt: number;
  userId?: string;
}

const contexts = new WeakMap<IncomingMessage, RequestContext>();

const MAX_REQUEST_ID_LENGTH = 128;
const VALID_REQUEST_ID = /^[A-Za-z0-9._:-]+$/;

/** Retrieve the request context attached by requestIdMiddleware, if any. */
export function getRequestContext(req: IncomingMessage): RequestContext | undefined {
  return contexts.get(req);
}

function sanitizeForwardedId(forwarded: string | string[] | undefined): string | undefined {
  if (Array.isArray(forwarded) && forwarded.length !== 1) return undefined;
  const candidate = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.trim();
  if (!candidate || candidate.length > MAX_REQUEST_ID_LENGTH || !VALID_REQUEST_ID.test(candidate)) {
    return undefined;
  }
  return candidate;
}

/**
 * Accepts an inbound `X-Request-Id` header when present, otherwise generates one.
 * Exposes the id via getRequestContext() and sets it on the response.
 */
export function requestIdMiddleware() {
  return (req: IncomingMessage, res: ServerResponse, next: (err?: any) => void): void => {
    const requestId = sanitizeForwardedId(req.headers["x-request-id"]) ?? generateId();

    contexts.set(req, { requestId, startedAt: Date.now() });
    res.setHeader("X-Request-Id", requestId);

    next();
  };
}

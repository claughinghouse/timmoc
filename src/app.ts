import { isIP } from "node:net";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import quotes from "./quotes.ts";
import type { UniqueCommitHistory } from "./unique-commits.ts";

const securityHeaders = {
  "content-type": "text/plain; charset=utf-8",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
} as const;

const expandIpv6 = (normalized: string): number[] => {
  const [leftPart = "", rightPart] = normalized.split("::");
  const left = leftPart === "" ? [] : leftPart.split(":").map((part) => Number.parseInt(part, 16));
  const right =
    rightPart === undefined || rightPart === ""
      ? []
      : rightPart.split(":").map((part) => Number.parseInt(part, 16));
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
};

/** Normalize IPv4 and mask IPv6 to its /64 prefix (unwrapping IPv4-mapped IPv6). */
export const canonicalizeIp = (ip: string): string => {
  if (isIP(ip) !== 6) return ip;
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const groups = expandIpv6(normalized);
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16).padStart(4, "0"))
    .join(":")}/64`;
};

const hashIp = (canonical: string, secret: Redacted.Redacted<string>) =>
  Effect.promise(async () => {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(Redacted.value(secret)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(canonical));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });

/** /unique records per-IP history and generates only after catalog exhaustion. */
export const app = Effect.fn("timmoc.request")(function* (
  histories: {
    readonly getByName: (name: string) => Pick<UniqueCommitHistory, "next">;
  },
  ipHashSecret: Redacted.Redacted<string>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.url, "https://timmoc.dev");

  if (url.pathname === "/robots.txt") {
    const headers = {
      ...securityHeaders,
      "cache-control": "public, max-age=86400",
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      return HttpServerResponse.text("Use GET or HEAD /robots.txt", {
        status: 405,
        headers: { ...securityHeaders, allow: "GET, HEAD" },
      });
    }
    if (request.method === "HEAD") return HttpServerResponse.empty({ status: 200, headers });
    // Inline the file in Worker builds without making Node's stack loader import raw text.
    const { default: robots } = yield* Effect.promise(() => import("./robots.txt?raw"));
    return HttpServerResponse.text(robots, { headers });
  }

  if (url.pathname === "/unique") {
    const headers = { ...securityHeaders, "cache-control": "private, no-store" };
    if (request.method !== "GET") {
      return HttpServerResponse.text(`Use GET ${url.pathname}`, {
        status: 405,
        headers: { ...headers, allow: "GET" },
      });
    }
    const ip = request.headers["cf-connecting-ip"];
    if (ip === undefined || isIP(ip) === 0) {
      return HttpServerResponse.text("Cloudflare client IP unavailable", {
        status: 400,
        headers,
      });
    }
    // Mask IPv6 to /64 and HMAC with a secret salt; no raw IP is stored or sent to AI.
    const key = yield* hashIp(canonicalizeIp(ip), ipHashSecret);
    const history = histories.getByName(key);
    return yield* history.next().pipe(
      Effect.map((outcome) => {
        switch (outcome.status) {
          case "ok":
            return HttpServerResponse.text(outcome.message, { headers });
          case "limited":
            return HttpServerResponse.text("AI rate limit exceeded; try again later", {
              status: 429,
              headers: { ...headers, "retry-after": String(outcome.retryAfter) },
            });
          case "unavailable":
            return HttpServerResponse.text("Generation unavailable; try again later", {
              status: 503,
              headers: { ...headers, "retry-after": "30" },
            });
        }
      }),
      Effect.catch(() =>
        Effect.succeed(
          HttpServerResponse.text("Commit history unavailable", {
            status: 503,
            headers,
          }),
        ),
      ),
    );
  }

  if (url.pathname !== "/") {
    return HttpServerResponse.text("Not found", {
      status: 404,
      headers: { ...securityHeaders, "cache-control": "no-store" },
    });
  }

  const rootHeaders = { ...securityHeaders, "cache-control": "no-store" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    return HttpServerResponse.text("Use GET or HEAD /", {
      status: 405,
      headers: { ...rootHeaders, allow: "GET, HEAD" },
    });
  }
  if (request.method === "HEAD") {
    return HttpServerResponse.empty({ status: 200, headers: rootHeaders });
  }

  const quote = yield* Random.choice(quotes);
  return HttpServerResponse.text(quote, { headers: rootHeaders });
});

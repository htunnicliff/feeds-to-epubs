import { type IncomingMessage, type ServerResponse, createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import type { Logger } from "../log.ts";
import type { RequestInfo } from "./router.ts";

export type FetchHandler = (req: Request, info: RequestInfo) => Promise<Response>;

export interface NodeServerOptions {
  handler: FetchHandler;
  publicUrl: URL;
  trustCfConnectingIp: boolean;
  maxBodyBytes: number;
  log: Logger;
}

function toRequest(req: IncomingMessage, base: URL, maxBodyBytes: number): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || key.startsWith(":")) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else headers.set(key, value);
  }
  // The public origin is fixed: never trust the Host header for URL building.
  const url = new URL(req.url ?? "/", base);
  const method = req.method ?? "GET";
  let body: ReadableStream<Uint8Array> | undefined;
  if (method !== "GET" && method !== "HEAD") {
    let seen = 0;
    const limited = Readable.from(
      (async function* () {
        for await (const chunk of req as AsyncIterable<Buffer>) {
          seen += chunk.byteLength;
          if (seen > maxBodyBytes) throw new Error("Request body too large");
          yield chunk;
        }
      })(),
    );
    body = Readable.toWeb(limited) as ReadableStream<Uint8Array>;
  }
  return new Request(url, { method, headers, body, duplex: "half" });
}

async function writeResponse(
  res: ServerResponse,
  response: Response,
  head: boolean,
): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    if (key === "set-cookie") return;
    headers[key] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  if (head || !response.body) {
    res.end();
    return;
  }
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    if (!res.write(chunk)) await new Promise((resolve) => res.once("drain", resolve));
  }
  res.end();
}

export function createNodeServer(opts: NodeServerOptions): Server {
  const server = createServer(async (req, res) => {
    const contentLength = Number(req.headers["content-length"] ?? 0);
    if (contentLength > opts.maxBodyBytes) {
      res.writeHead(413, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end("Request body too large");
      return;
    }
    const cfIp = req.headers["cf-connecting-ip"];
    const ip =
      (opts.trustCfConnectingIp && typeof cfIp === "string" ? cfIp : req.socket.remoteAddress) ??
      "unknown";
    try {
      const request = toRequest(req, opts.publicUrl, opts.maxBodyBytes);
      // Downstream (incl. Better Auth's rate limiter) reads the client IP from
      // this header, so it always holds the address we decided to trust.
      request.headers.set("cf-connecting-ip", ip);
      const response = await opts.handler(request, { ip });
      await writeResponse(res, response, req.method === "HEAD");
    } catch (err) {
      opts.log.error("unhandled request error", { err, path: req.url });
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Internal error");
    }
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 65_000;
  return server;
}

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface MockRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body?: string;
}

export interface MockServer {
  url: string;
  requests: MockRequest[];
  close: () => Promise<void>;
}

export async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server = createServer((req, res) => {
    const request: MockRequest = {
      method: req.method,
      url: req.url,
      headers: req.headers,
    };
    requests.push(request);
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (body.length > 0) {
        request.body = body;
      }
      handler(req, res);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock server did not bind to a port");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

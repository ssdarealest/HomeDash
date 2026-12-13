interface FetchApp {
  fetch(request: Request, bindings?: { peerAddress?: string }): Response | Promise<Response>;
}
interface PeerServer {
  requestIP(request: Request): { address: string } | null;
}

/** Bun supplies requestIP from the actual connection, never request headers. */
export function createRequestHandler(app: FetchApp) {
  return (request: Request, server?: PeerServer) => app.fetch(request, {
    peerAddress: server?.requestIP(request)?.address,
  });
}

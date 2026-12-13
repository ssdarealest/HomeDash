import { expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRequestHandler } from '../src/request-handler';

it('takes peer identity from the host socket rather than forwarding headers', async () => {
  const app = new Hono<{ Bindings: { peerAddress?: string } }>();
  app.get('/', c => c.json({ peer: c.env?.peerAddress }));
  const request = new Request('http://localhost/', { headers: { 'X-Forwarded-For': '203.0.113.1', Forwarded: 'for=203.0.113.2', 'X-Real-IP': '203.0.113.3' } });
  const requestIP = vi.fn(() => ({ address: '192.0.2.4' }));
  const response = await createRequestHandler(app)(request, { requestIP });
  expect(requestIP).toHaveBeenCalledWith(request);
  expect(await response.json()).toEqual({ peer: '192.0.2.4' });
});
it('keeps unknown socket identity absent instead of using caller headers', async () => {
  const fetch = vi.fn(() => new Response());
  const request = new Request('http://localhost/', { headers: { 'X-Forwarded-For': '203.0.113.1' } });
  await createRequestHandler({ fetch })(request, { requestIP: () => null });
  expect(fetch).toHaveBeenCalledWith(request, { peerAddress: undefined });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paymentDriver, realPaymentsOn, testPaymentsOn } from '$lib/server/payments';
import { receiveSquareWebhook } from '$lib/server/square';
import { chooseSquareLocation, connectSquare, disconnectSquare, forgetSquareCache, squareStatus, withSquareConnection } from '$lib/server/squareConnect';
import { ownerToolCall } from '$lib/server/mcp/webmcp';
import { db, store } from './helpers';

const origin = 'https://shop.example';
const PROD_TOKEN = 'EAAAprod-token-0123456789abcdef';
const SANDBOX_TOKEN = 'EAAAsandbox-token-0123456789abcdef';
const bare = { ...store, PAYMENT_DRIVER: '', SQUARE_ACCESS_TOKEN: undefined, SQUARE_LOCATION_ID: undefined, SQUARE_WEBHOOK_SIGNATURE_KEY: undefined, SQUARE_ENVIRONMENT: undefined };

type Call = { url: string; method: string; auth: string | null; body: Record<string, unknown> | null };

function fakeSquare(opts: { token: string; host: 'connect.squareup.com' | 'connect.squareupsandbox.com'; locations: unknown[]; subscriptions?: { id: string; notification_url: string }[] }) {
  const calls: Call[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('authorization');
    calls.push({ url: url.href, method, auth, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.host !== opts.host || auth !== `Bearer ${opts.token}`) return Response.json({ errors: [{ code: 'UNAUTHORIZED' }] }, { status: 401 });
    const path = url.pathname;
    if (path === '/v2/locations') return Response.json({ locations: opts.locations });
    if (path === '/v2/merchants/me') return Response.json({ merchant: { id: 'MERCHANT1', business_name: 'Three Times a Lady' } });
    if (path === '/v2/webhooks/subscriptions' && method === 'GET') return Response.json({ subscriptions: opts.subscriptions ?? [] });
    if (path === '/v2/webhooks/subscriptions' && method === 'POST') return Response.json({ subscription: { id: 'WH-NEW', signature_key: 'fresh-signature-key' } });
    if (/^\/v2\/webhooks\/subscriptions\/[^/]+\/signature-key$/.test(path)) return Response.json({ signature_key: 'rotated-signature-key' });
    if (/^\/v2\/webhooks\/subscriptions\/[^/]+$/.test(path)) return Response.json(method === 'DELETE' ? {} : { subscription: {} });
    return Response.json({ errors: [{ code: 'NOT_FOUND' }] }, { status: 404 });
  });
  return { calls, spy };
}

const shop = { id: 'LOC-SHOP', name: 'Race Street', status: 'ACTIVE', capabilities: ['CREDIT_CARD_PROCESSING'] };

async function sign(key: string, url: string, body: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(url + body)))));
}

beforeEach(async () => {
  await db.batch([db.prepare('DELETE FROM square_connection'), db.prepare('DELETE FROM square_pending')]);
  forgetSquareCache();
});
afterEach(() => vi.restoreAllMocks());

describe('Connect Square with one pasted token', () => {
  it('finds her live account and one location, registers the webhook itself, and turns card payments on', async () => {
    const { calls } = fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop, { id: 'OLD', name: 'Closed shop', status: 'INACTIVE', capabilities: ['CREDIT_CARD_PROCESSING'] }] });
    const status = await connectSquare(db, bare, `  ${PROD_TOKEN}\n`, origin);
    expect(status).toMatchObject({ how: 'store', connected: true, live: true, business_name: 'Three Times a Lady', location_name: 'Race Street', choose_from: null });
    const made = calls.find((c) => c.url.endsWith('/v2/webhooks/subscriptions') && c.method === 'POST')!;
    expect(made.body).toMatchObject({ subscription: { notification_url: 'https://shop.example/square/webhook', event_types: ['payment.created', 'payment.updated', 'refund.created', 'refund.updated'] } });

    const saved = await db.prepare('SELECT * FROM square_connection').first<Record<string, string>>();
    expect(JSON.stringify(saved)).not.toContain(PROD_TOKEN);
    expect(JSON.stringify(saved)).not.toContain('fresh-signature-key');
    expect(JSON.stringify(status)).not.toContain(PROD_TOKEN);

    forgetSquareCache();
    const env = await withSquareConnection(bare);
    expect(env).toMatchObject({ SQUARE_ACCESS_TOKEN: PROD_TOKEN, SQUARE_LOCATION_ID: 'LOC-SHOP', SQUARE_WEBHOOK_SIGNATURE_KEY: 'fresh-signature-key', SQUARE_ENVIRONMENT: 'production' });
    expect(paymentDriver(env)).toBe('square');
    expect(realPaymentsOn(env)).toBe(true);
  });

  it('accepts Square webhooks signed with the key it registered', async () => {
    fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop] });
    await connectSquare(db, bare, PROD_TOKEN, origin);
    forgetSquareCache();
    const env = await withSquareConnection(bare);
    const body = JSON.stringify({ type: 'payment.updated', data: { object: { payment: { id: 'P1', status: 'APPROVED' } } } });
    const good = new Request(`${origin}/square/webhook`, { method: 'POST', body, headers: { 'x-square-hmacsha256-signature': await sign('fresh-signature-key', `${origin}/square/webhook`, body) } });
    expect((await receiveSquareWebhook(db, env, good)).status).toBe(200);
    const bad = new Request(`${origin}/square/webhook`, { method: 'POST', body, headers: { 'x-square-hmacsha256-signature': await sign('wrong', `${origin}/square/webhook`, body) } });
    expect((await receiveSquareWebhook(db, env, bad)).status).toBe(403);
  });

  it('knows a sandbox token is a test, asks which location when there are several, and reuses its old webhook', async () => {
    const { calls } = fakeSquare({
      token: SANDBOX_TOKEN,
      host: 'connect.squareupsandbox.com',
      locations: [shop, { id: 'LOC-BOOTH', name: 'Craft fair booth', status: 'ACTIVE', capabilities: ['CREDIT_CARD_PROCESSING'] }],
      subscriptions: [{ id: 'WH-OLD', notification_url: 'https://shop.example/square/webhook' }],
    });
    const asked = await connectSquare(db, bare, SANDBOX_TOKEN, origin);
    expect(asked).toMatchObject({ connected: false, live: false, choose_from: [{ id: 'LOC-SHOP', name: 'Race Street' }, { id: 'LOC-BOOTH', name: 'Craft fair booth' }] });
    expect(paymentDriver(await withSquareConnection(bare))).toBe('test');

    await expect(chooseSquareLocation(db, bare, 'LOC-ELSEWHERE', origin)).rejects.toThrow('isn’t one of the choices');
    const done = await chooseSquareLocation(db, bare, 'LOC-BOOTH', origin);
    expect(done).toMatchObject({ connected: true, live: false, location_name: 'Craft fair booth' });
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v2/webhooks/subscriptions'))).toBe(false);
    expect(calls.some((c) => c.url.endsWith('/v2/webhooks/subscriptions/WH-OLD/signature-key'))).toBe(true);
    const env = await withSquareConnection(bare);
    expect(env).toMatchObject({ SQUARE_ENVIRONMENT: 'sandbox', SQUARE_WEBHOOK_SIGNATURE_KEY: 'rotated-signature-key' });
    expect(testPaymentsOn(env)).toBe(false);
    expect(realPaymentsOn(env)).toBe(false);
  });

  it('refuses a token Square does not know, and saves nothing', async () => {
    fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop] });
    await expect(connectSquare(db, bare, 'EAAAnot-her-token-0123456789', origin)).rejects.toThrow('didn’t accept that token');
    await expect(connectSquare(db, bare, 'hello', origin)).rejects.toThrow('doesn’t look like');
    expect(await db.prepare('SELECT COUNT(*) AS n FROM square_connection').first('n')).toBe(0);
  });

  it('says so when no location can take cards', async () => {
    fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [{ ...shop, capabilities: [] }] });
    await expect(connectSquare(db, bare, PROD_TOKEN, origin)).rejects.toThrow('no location that can take card payments');
  });

  it('leaves the manual Cloudflare secrets in charge when they are set', async () => {
    const manual = { ...bare, SQUARE_ACCESS_TOKEN: 'dash-token', SQUARE_LOCATION_ID: 'LOC-DASH', SQUARE_WEBHOOK_SIGNATURE_KEY: 'dash-sig', SQUARE_ENVIRONMENT: 'production' };
    await expect(connectSquare(db, manual, PROD_TOKEN, origin)).rejects.toThrow('Cloudflare settings');
    fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop] });
    await connectSquare(db, bare, PROD_TOKEN, origin);
    expect(await withSquareConnection(manual)).toBe(manual);
    expect(await squareStatus(db, manual)).toMatchObject({ how: 'dashboard', connected: true, live: true });
  });

  it('disconnects: removes the webhook at Square and goes back to test checkout', async () => {
    const { calls } = fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop] });
    await connectSquare(db, bare, PROD_TOKEN, origin);
    expect(await disconnectSquare(db, bare.STORE_KEY)).toBe(true);
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/v2/webhooks/subscriptions/WH-NEW'))).toBe(true);
    const env = await withSquareConnection(bare);
    expect(paymentDriver(env)).toBe('test');
    expect(await squareStatus(db, env)).toMatchObject({ how: 'none', connected: false });
    expect(await disconnectSquare(db, bare.STORE_KEY)).toBe(false);
  });

  it('cannot open a saved token without the store key', async () => {
    fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop] });
    await expect(connectSquare(db, { ...bare, STORE_KEY: 'short' }, PROD_TOKEN, origin)).rejects.toThrow('STORE_KEY');
    await connectSquare(db, bare, PROD_TOKEN, origin);
    forgetSquareCache();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const changedKey = { ...bare, STORE_KEY: 'a-different-store-key-0123456789abcdef' };
    const other = await withSquareConnection(changedKey);
    expect(() => paymentDriver(other)).toThrow('Square is not connected yet');
    expect(testPaymentsOn(other)).toBe(false);
    expect(await squareStatus(db, changedKey)).toMatchObject({ how: 'store', connected: false, live: false, problem: expect.stringContaining('STORE_KEY changed') });
  });

  it('never falls back to free test checkout when the saved connection cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { prepare: () => ({ first: async () => { throw new Error('D1_ERROR: network'); } }) } as unknown as D1Database;
    const env = await withSquareConnection({ ...bare, DB: broken });
    expect(() => paymentDriver(env)).toThrow('Square is not connected yet');
    const fresh = { prepare: () => ({ first: async () => { throw new Error('D1_ERROR: no such table: square_connection'); } }) } as unknown as D1Database;
    forgetSquareCache();
    expect(paymentDriver(await withSquareConnection({ ...bare, DB: fresh }))).toBe('test');
  });

  it('keeps taking payments on the old connection until a new token is fully connected', async () => {
    fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop] });
    await connectSquare(db, bare, PROD_TOKEN, origin);
    vi.restoreAllMocks();
    const { calls } = fakeSquare({ token: SANDBOX_TOKEN, host: 'connect.squareupsandbox.com', locations: [shop, { id: 'LOC-BOOTH', name: 'Craft fair booth', status: 'ACTIVE', capabilities: ['CREDIT_CARD_PROCESSING'] }] });
    const asked = await connectSquare(db, bare, SANDBOX_TOKEN, origin);
    expect(asked).toMatchObject({ connected: true, live: true, location_name: 'Race Street', choose_from: [{ id: 'LOC-SHOP' }, { id: 'LOC-BOOTH' }] });
    forgetSquareCache();
    expect(await withSquareConnection(bare)).toMatchObject({ SQUARE_ACCESS_TOKEN: PROD_TOKEN, SQUARE_ENVIRONMENT: 'production' });
    await chooseSquareLocation(db, bare, 'LOC-BOOTH', origin);
    forgetSquareCache();
    expect(await withSquareConnection(bare)).toMatchObject({ SQUARE_ACCESS_TOKEN: SANDBOX_TOKEN, SQUARE_ENVIRONMENT: 'sandbox', SQUARE_LOCATION_ID: 'LOC-BOOTH' });
    const removed = calls.find((c) => c.method === 'DELETE');
    expect(removed?.url).toBe('https://connect.squareup.com/v2/webhooks/subscriptions/WH-NEW');
    expect(await squareStatus(db, bare)).toMatchObject({ choose_from: null });
  });

  it('says checkout stays in test mode when PAYMENT_DRIVER=test is set in Cloudflare', async () => {
    fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop] });
    await connectSquare(db, bare, PROD_TOKEN, origin);
    forgetSquareCache();
    const forced = await withSquareConnection({ ...bare, PAYMENT_DRIVER: 'test' });
    expect(paymentDriver(forced)).toBe('test');
    expect(await squareStatus(db, forced)).toMatchObject({ connected: false, live: false, problem: expect.stringContaining('PAYMENT_DRIVER') });
  });

  it('lets Muse read the status, with the page to connect on, and never the token', async () => {
    fakeSquare({ token: PROD_TOKEN, host: 'connect.squareup.com', locations: [shop] });
    await connectSquare(db, bare, PROD_TOKEN, origin);
    forgetSquareCache();
    const env = await withSquareConnection(bare);
    const res = await ownerToolCall(
      new Request(`${origin}/admin/tools`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', origin },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'payment_status', arguments: {} } }),
      }),
      env,
      true,
    );
    const text = await res.text();
    expect(text).toContain('Race Street');
    expect(text).toContain('https://shop.example/admin/payments');
    expect(text).not.toContain(PROD_TOKEN);
    expect(text).not.toContain('fresh-signature-key');
  });
});

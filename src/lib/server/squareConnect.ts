import { MIN_STORE_KEY, type StoreEnv } from './mcp/env';
import { SQUARE_VERSION, SquareError } from './square';

export const SQUARE_EVENTS = ['payment.created', 'payment.updated', 'refund.created', 'refund.updated'];
export const WEBHOOK_PATH = '/square/webhook';
const CACHE_MS = 5_000;

type SquareMode = 'production' | 'sandbox';
type Choice = { id: string; name: string };
type Connection = {
  environment: SquareMode;
  token_sealed: string;
  merchant_id: string | null;
  business_name: string | null;
  location_id: string;
  location_name: string | null;
  webhook_id: string;
  signature_key_sealed: string;
  connected_at: string;
};
type Pending = { environment: SquareMode; token_sealed: string; merchant_id: string | null; business_name: string | null; choices: string };

export type SquareKeys = Pick<StoreEnv, 'SQUARE_ACCESS_TOKEN' | 'SQUARE_LOCATION_ID' | 'SQUARE_WEBHOOK_SIGNATURE_KEY' | 'SQUARE_ENVIRONMENT' | 'SQUARE_CONNECTED_HERE' | 'PAYMENT_DRIVER'>;
type KeyEnv = Pick<StoreEnv, 'STORE_KEY'> & Partial<SquareKeys>;

export type SquareStatus = {
  how: 'dashboard' | 'store' | 'none';
  connected: boolean;
  live: boolean;
  business_name: string | null;
  location_name: string | null;
  connected_at: string | null;
  choose_from: Choice[] | null;
  problem: string | null;
};

export class SquareConnectProblem extends Error {}

const UNREADABLE = 'The saved Square connection can’t be opened (the store’s STORE_KEY changed). Checkout is asking shoppers to call until you paste your Square token again.';

let cached: { at: number; keys: Partial<SquareKeys> } | null = null;

export function forgetSquareCache(): void {
  cached = null;
}

function dashboardKeys(env: Partial<SquareKeys>): boolean {
  return Boolean(env.SQUARE_ACCESS_TOKEN?.trim()) && !env.SQUARE_CONNECTED_HERE;
}

async function sealKey(storeKey: string | undefined): Promise<CryptoKey> {
  if (!storeKey || storeKey.length < MIN_STORE_KEY) throw new SquareConnectProblem('The store is missing its STORE_KEY secret, so it cannot keep a Square key safely. Whoever set up the store can add it.');
  const raw = await crypto.subtle.importKey('raw', new TextEncoder().encode(storeKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('square-connection') },
    raw,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function seal(storeKey: string | undefined, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealKey(storeKey), new TextEncoder().encode(plain)));
  const out = new Uint8Array(iv.length + box.length);
  out.set(iv);
  out.set(box, iv.length);
  return btoa(String.fromCharCode(...out));
}

async function unseal(storeKey: string | undefined, sealed: string): Promise<string> {
  try {
    const bytes = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, await sealKey(storeKey), bytes.subarray(12));
    return new TextDecoder().decode(plain);
  } catch {
    throw new SquareConnectProblem(UNREADABLE);
  }
}

function host(mode: SquareMode): string {
  return mode === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com';
}

const REFUSED = Symbol('refused');

async function ask<T>(mode: SquareMode, token: string, path: string, init: { method?: string; body?: unknown; refusedOk?: boolean } = {}): Promise<T | typeof REFUSED> {
  let res: Response;
  try {
    res = await fetch(`${host(mode)}${path}`, {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, 'square-version': SQUARE_VERSION, 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new SquareConnectProblem("Square couldn't be reached just now. Try again in a minute.");
  }
  const data = (await res.json().catch(() => ({}))) as T & { errors?: { code?: string; detail?: string }[] };
  if (res.status === 401 && init.refusedOk) return REFUSED;
  if (res.status === 401 || res.status === 403) throw new SquareConnectProblem('Square refused that token for this step. Copy the Access token again from the Credentials page of your Square app and paste it here.');
  if (!res.ok || data.errors?.length) {
    const e = data.errors?.[0];
    throw new SquareError(`Square said no (${res.status}${e?.code ? ` ${e.code}` : ''}): ${e?.detail ?? 'no details'}`);
  }
  return data;
}

async function call<T>(mode: SquareMode, token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  return (await ask<T>(mode, token, path, init)) as T;
}

async function connection(db: D1Database): Promise<Connection | null> {
  return db.prepare('SELECT * FROM square_connection WHERE id = 1').first<Connection>();
}

async function pending(db: D1Database): Promise<Pending | null> {
  return db.prepare('SELECT * FROM square_pending WHERE id = 1').first<Pending>();
}

function missingTable(e: unknown): boolean {
  return e instanceof Error && e.message.includes('no such table');
}

export async function storedSquareKeys(db: D1Database, storeKey: string | undefined): Promise<Partial<SquareKeys>> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.keys;
  let r: Connection | null;
  try {
    r = await connection(db);
  } catch (e) {
    if (missingTable(e)) return {};
    console.error('Square connection could not be read', e instanceof Error ? e.message : e);
    return { PAYMENT_DRIVER: 'square' };
  }
  let keys: Partial<SquareKeys> = {};
  if (r) {
    try {
      keys = {
        SQUARE_ACCESS_TOKEN: await unseal(storeKey, r.token_sealed),
        SQUARE_LOCATION_ID: r.location_id,
        SQUARE_WEBHOOK_SIGNATURE_KEY: await unseal(storeKey, r.signature_key_sealed),
        SQUARE_ENVIRONMENT: r.environment,
        SQUARE_CONNECTED_HERE: 'yes',
      };
    } catch {
      console.error(UNREADABLE);
      keys = { PAYMENT_DRIVER: 'square' };
    }
  }
  cached = { at: Date.now(), keys };
  return keys;
}

export async function withSquareConnection<E extends Partial<SquareKeys> & { DB: D1Database; STORE_KEY?: string }>(env: E): Promise<E> {
  if (dashboardKeys(env)) return env;
  const keys = await storedSquareKeys(env.DB, env.STORE_KEY);
  if (!Object.keys(keys).length) return env;
  return { ...env, ...keys, PAYMENT_DRIVER: env.PAYMENT_DRIVER?.trim() || keys.PAYMENT_DRIVER || '' };
}

export async function squareStatus(db: D1Database, env: KeyEnv): Promise<SquareStatus> {
  const isLive = (mode: string | undefined | null) => mode?.trim().toLowerCase() === 'production';
  const forcedTest = env.PAYMENT_DRIVER?.trim() === 'test';
  const none: SquareStatus = { how: 'none', connected: false, live: false, business_name: null, location_name: null, connected_at: null, choose_from: null, problem: null };
  if (dashboardKeys(env)) {
    return { ...none, how: 'dashboard', connected: !forcedTest && Boolean(env.SQUARE_LOCATION_ID?.trim() && env.SQUARE_WEBHOOK_SIGNATURE_KEY?.trim()), live: !forcedTest && isLive(env.SQUARE_ENVIRONMENT) };
  }
  const [r, p] = await Promise.all([connection(db), pending(db)]);
  if (!r && !p) return none;
  let problem: string | null = null;
  if (r) {
    try {
      await unseal(env.STORE_KEY, r.token_sealed);
      await unseal(env.STORE_KEY, r.signature_key_sealed);
    } catch (e) {
      problem = e instanceof Error ? e.message : UNREADABLE;
    }
    if (!problem && forcedTest) problem = 'PAYMENT_DRIVER is set to test in Cloudflare, so checkout stays in test mode.';
  }
  const ok = Boolean(r) && !problem;
  return {
    how: 'store',
    connected: ok,
    live: ok && isLive(r?.environment),
    business_name: p?.business_name ?? r?.business_name ?? null,
    location_name: r?.location_name ?? null,
    connected_at: r?.connected_at ?? null,
    choose_from: p ? (JSON.parse(p.choices) as Choice[]) : null,
    problem,
  };
}

type Location = { id: string; name?: string; status?: string; capabilities?: string[] };

export async function connectSquare(db: D1Database, env: KeyEnv, pasted: string, origin: string): Promise<SquareStatus> {
  if (dashboardKeys(env)) throw new SquareConnectProblem('Square is already connected through the Cloudflare settings. To connect here instead, delete SQUARE_ACCESS_TOKEN there first.');
  const token = pasted.trim().replace(/^Bearer\s+/i, '');
  if (token.length < 20 || /\s/.test(token)) throw new SquareConnectProblem('That doesn’t look like a Square access token. Copy the whole Access token from the Credentials page of your Square app and paste it here.');
  await sealKey(env.STORE_KEY);
  let mode: SquareMode | null = null;
  let locations: Location[] = [];
  for (const m of ['production', 'sandbox'] as const) {
    const found = await ask<{ locations?: Location[] }>(m, token, '/v2/locations', { refusedOk: true });
    if (found === REFUSED) continue;
    mode = m;
    locations = found.locations ?? [];
    break;
  }
  if (!mode) throw new SquareConnectProblem('Square didn’t accept that token. Copy it again from the Credentials page of your Square app (the whole thing) and paste it here.');
  const me = await call<{ merchant?: { id?: string; business_name?: string } }>(mode, token, '/v2/merchants/me');
  const usable = locations.filter((l) => l.status === 'ACTIVE' && (l.capabilities ?? []).includes('CREDIT_CARD_PROCESSING')).map((l) => ({ id: l.id, name: l.name ?? l.id }));
  if (!usable.length) throw new SquareConnectProblem('Your Square account has no location that can take card payments yet. Finish setting up your account in the Square app, then try again.');
  const who = { merchant_id: me.merchant?.id ?? null, business_name: me.merchant?.business_name ?? null };
  if (usable.length === 1) {
    await finish(db, env, origin, mode, token, who, usable[0]);
    return squareStatus(db, env);
  }
  await db
    .prepare('INSERT OR REPLACE INTO square_pending (id, environment, token_sealed, merchant_id, business_name, choices) VALUES (1, ?, ?, ?, ?, ?)')
    .bind(mode, await seal(env.STORE_KEY, token), who.merchant_id, who.business_name, JSON.stringify(usable))
    .run();
  return squareStatus(db, env);
}

async function registerWebhook(mode: SquareMode, token: string, url: string): Promise<{ id: string; signatureKey: string }> {
  let existing: { id: string } | undefined;
  let cursor: string | undefined;
  do {
    const page = await call<{ subscriptions?: { id: string; notification_url?: string }[]; cursor?: string }>(mode, token, `/v2/webhooks/subscriptions?include_disabled=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    existing = (page.subscriptions ?? []).find((s) => s.notification_url === url);
    cursor = page.cursor;
  } while (!existing && cursor);
  if (existing) {
    const path = `/v2/webhooks/subscriptions/${encodeURIComponent(existing.id)}`;
    await call(mode, token, path, { method: 'PUT', body: { subscription: { enabled: true, event_types: SQUARE_EVENTS, api_version: SQUARE_VERSION } } });
    const rotated = await call<{ signature_key?: string }>(mode, token, `${path}/signature-key`, { method: 'POST', body: { idempotency_key: crypto.randomUUID() } });
    if (!rotated.signature_key) throw new SquareError('Square did not return a signature key.');
    return { id: existing.id, signatureKey: rotated.signature_key };
  }
  const made = await call<{ subscription?: { id: string; signature_key?: string } }>(mode, token, '/v2/webhooks/subscriptions', {
    method: 'POST',
    body: { idempotency_key: crypto.randomUUID(), subscription: { name: 'Store', event_types: SQUARE_EVENTS, notification_url: url, api_version: SQUARE_VERSION } },
  });
  if (!made.subscription?.id || !made.subscription.signature_key) throw new SquareError('Square did not return a signature key.');
  return { id: made.subscription.id, signatureKey: made.subscription.signature_key };
}

async function removeWebhook(storeKey: string | undefined, old: Connection): Promise<void> {
  try {
    await call(old.environment, await unseal(storeKey, old.token_sealed), `/v2/webhooks/subscriptions/${encodeURIComponent(old.webhook_id)}`, { method: 'DELETE' });
  } catch (e) {
    console.log('Old Square webhook not removed:', e instanceof Error ? e.message : e);
  }
}

async function finish(db: D1Database, env: KeyEnv, origin: string, mode: SquareMode, token: string, who: { merchant_id: string | null; business_name: string | null }, place: Choice): Promise<void> {
  const hook = await registerWebhook(mode, token, `${origin}${WEBHOOK_PATH}`);
  const old = await connection(db);
  await db.batch([
    db
      .prepare('INSERT OR REPLACE INTO square_connection (id, environment, token_sealed, merchant_id, business_name, location_id, location_name, webhook_id, signature_key_sealed) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(mode, await seal(env.STORE_KEY, token), who.merchant_id, who.business_name, place.id, place.name, hook.id, await seal(env.STORE_KEY, hook.signatureKey)),
    db.prepare('DELETE FROM square_pending WHERE id = 1'),
  ]);
  forgetSquareCache();
  if (old && (old.environment !== mode || old.webhook_id !== hook.id)) await removeWebhook(env.STORE_KEY, old);
}

export async function chooseSquareLocation(db: D1Database, env: KeyEnv, locationId: string, origin: string): Promise<SquareStatus> {
  const p = await pending(db);
  if (!p) throw new SquareConnectProblem('Paste your Square access token first.');
  const choice = (JSON.parse(p.choices) as Choice[]).find((c) => c.id === locationId);
  if (!choice) throw new SquareConnectProblem('That location isn’t one of the choices. Pick one from the list.');
  await finish(db, env, origin, p.environment, await unseal(env.STORE_KEY, p.token_sealed), p, choice);
  return squareStatus(db, env);
}

export async function cancelSquareChoice(db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM square_pending WHERE id = 1').run();
}

export async function disconnectSquare(db: D1Database, storeKey: string | undefined): Promise<boolean> {
  const r = await connection(db);
  const p = await pending(db);
  if (!r && !p) return false;
  if (r) await removeWebhook(storeKey, r);
  await db.batch([db.prepare('DELETE FROM square_connection WHERE id = 1'), db.prepare('DELETE FROM square_pending WHERE id = 1')]);
  forgetSquareCache();
  return true;
}

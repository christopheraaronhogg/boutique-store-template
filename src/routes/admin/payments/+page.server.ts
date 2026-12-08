import { fail } from '@sveltejs/kit';
import { publicOrigin } from '$lib/server/mcp/env';
import { ownerOnly } from '$lib/server/owner/sessions';
import { SquareError } from '$lib/server/square';
import { cancelSquareChoice, chooseSquareLocation, connectSquare, disconnectSquare, SquareConnectProblem, squareStatus } from '$lib/server/squareConnect';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, platform }) => ({ square: await squareStatus(locals.db, platform!.env) });

function plain(e: unknown) {
  if (e instanceof SquareConnectProblem) return fail(422, { problem: e.message });
  if (e instanceof SquareError) return fail(502, { problem: `Square wouldn’t finish connecting. ${e.message}` });
  throw e;
}

export const actions: Actions = {
  connect: async ({ locals, request, platform }) => {
    ownerOnly(locals);
    const token = String((await request.formData()).get('token') ?? '');
    try {
      const now = await connectSquare(locals.db, platform!.env, token, publicOrigin(platform!.env));
      return { done: now.connected ? `Connected to Square${now.business_name ? ` (${now.business_name})` : ''}. Card payments are on.` : 'Square accepted your token. Now pick which location gets the payments.' };
    } catch (e) {
      return plain(e);
    }
  },
  location: async ({ locals, request, platform }) => {
    ownerOnly(locals);
    const id = String((await request.formData()).get('location') ?? '');
    try {
      await chooseSquareLocation(locals.db, platform!.env, id, publicOrigin(platform!.env));
      return { done: 'Connected to Square. Card payments are on.' };
    } catch (e) {
      return plain(e);
    }
  },
  cancelChoice: async ({ locals }) => {
    ownerOnly(locals);
    await cancelSquareChoice(locals.db);
    return { done: 'Kept your Square connection as it was.' };
  },
  disconnect: async ({ locals, platform }) => {
    ownerOnly(locals);
    return (await disconnectSquare(locals.db, platform!.env.STORE_KEY)) ? { done: 'Square is disconnected. Checkout is back to test mode.' } : { done: 'Square wasn’t connected here.' };
  },
};

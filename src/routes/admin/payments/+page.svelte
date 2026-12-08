<script lang="ts">
  import { enhance } from '$app/forms';
  import { keep } from '$lib/adminForms';
  import Toast from '$lib/components/admin/Toast.svelte';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();
  const sq = $derived(data.square);
  let sure = $state(false);
</script>

<h1>Card payments</h1>
<Toast result={form} back="/admin/payments" />

{#if sq.how === 'dashboard'}
  <p class="help">Square is {sq.connected ? 'connected' : 'partly set up'} through the Cloudflare settings{sq.live ? '' : ', in test mode'}. To change it, edit the Square secrets in Cloudflare (see SQUARE.md).</p>
{:else}
  {#if sq.problem}<p class="help" role="alert"><b>{sq.problem}</b></p>{/if}
  {#if sq.connected}
    <ul class="rows">
      <li>
        <div class="grow">
          <div class="namerow"><span class="title">Connected to Square</span><span class="pill">{sq.live ? 'Live' : 'Test mode'}</span></div>
          {#if sq.business_name && !sq.choose_from}<div class="meta">{sq.business_name}</div>{/if}
          {#if sq.location_name}<div class="meta">Payments go to {sq.location_name}</div>{/if}
        </div>
      </li>
    </ul>
    <p class="help">{sq.live ? 'Shoppers pay on Square’s secure page, and the money goes to your Square account.' : 'This is a Square test (sandbox) key, so no real money moves. Paste your Production token below to go live.'}</p>
  {:else if !sq.choose_from && !sq.problem}
    <p class="help">Checkout is in test mode: no money moves until Square is connected.</p>
  {/if}
  {#if sq.choose_from}
    <h2>Pick a location</h2>
    <p class="help">Square accepted your new token{sq.business_name ? ` for ${sq.business_name}` : ''}. Which location should online payments go to?{sq.connected ? ' Until you pick, payments keep going where they go now.' : ''}</p>
    <form method="post" action="?/location" class="stack" use:enhance={keep}>
      {#each sq.choose_from as l (l.id)}
        <label class="check"><input type="radio" name="location" value={l.id} required /> {l.name}</label>
      {/each}
      <button class="btn btn-hot" type="submit">Use this location</button>
    </form>
    <form method="post" action="?/cancelChoice" use:enhance={keep}><button class="sbtn" type="submit">Never mind</button></form>
  {/if}
{/if}

{#snippet connectForm()}
  <ol class="help">
    <li>On a computer, open <a href="https://developer.squareup.com/apps" target="_blank" rel="noopener">developer.squareup.com/apps</a> and sign in with your normal Square login.</li>
    <li>Tap <b>Create an application</b> and call it "My website". It’s free.</li>
    <li>Turn the switch at the top to <b>Production</b>, open <b>Credentials</b>, and copy the <b>Access token</b>.</li>
    <li>Paste it here and tap Connect. The store does the rest: it picks your location and tells Square where to send payments.</li>
  </ol>
  <p class="help">Want to try it first with no real money? Leave the switch on Sandbox and paste the Sandbox access token instead.</p>
  <form method="post" action="?/connect" class="stack" use:enhance={keep}>
    <div class="field"><label for="token">Square access token</label><span class="hint">Only paste it here, never in a chat or email.</span><input id="token" name="token" type="password" autocomplete="off" spellcheck="false" required /></div>
    <button class="btn btn-hot" type="submit">Connect Square</button>
  </form>
{/snippet}

{#if sq.how === 'none' || (sq.how === 'store' && !sq.connected && !sq.choose_from)}
  <h2>Connect Square</h2>
  {@render connectForm()}
{:else if sq.how === 'store' && !sq.choose_from}
  <details>
    <summary class="sbtn">Use a different Square token</summary>
    {@render connectForm()}
  </details>
{/if}

{#if sq.how === 'store'}
  <h2>Disconnect</h2>
  <p class="help">Turns card payments off. Checkout goes back to test mode until you connect again.</p>
  {#if sure}
    <form method="post" action="?/disconnect" use:enhance={keep}>
      <button class="btn" type="submit">Yes, disconnect Square</button>
      <button class="sbtn" type="button" onclick={() => (sure = false)}>Keep it</button>
    </form>
  {:else}
    <button class="sbtn" type="button" onclick={() => (sure = true)}>Disconnect Square</button>
  {/if}
{/if}

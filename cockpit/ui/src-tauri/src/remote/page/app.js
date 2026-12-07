// Remote Control's minimal page (R1). Pairs this phone with a passkey, signs in, and asks the
// desk "who am I" over the WebSocket. The sign-in token lives in this page's memory only: never in
// storage, a cookie or a URL. Text from the desk is shown with textContent, never as HTML.
'use strict';

const $ = (id) => document.getElementById(id);
const status = (text) => {
  $('status').textContent = text;
};

const fromB64 = (s) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0)).buffer;
};
const toB64 = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'omit',
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `refused (${res.status})`);
  return data;
}

function creationOptions(o) {
  const pk = { ...o.publicKey };
  pk.challenge = fromB64(pk.challenge);
  pk.user = { ...pk.user, id: fromB64(pk.user.id) };
  pk.excludeCredentials = (pk.excludeCredentials || []).map((c) => ({ ...c, id: fromB64(c.id) }));
  return { publicKey: pk };
}

function requestOptions(o) {
  const pk = { ...o.publicKey };
  pk.challenge = fromB64(pk.challenge);
  pk.allowCredentials = (pk.allowCredentials || []).map((c) => ({ ...c, id: fromB64(c.id) }));
  return { publicKey: pk };
}

async function pair(code) {
  const name = $('name').value.trim();
  if (!name) return status('Name this phone first.');
  $('pair-go').disabled = true;
  try {
    const begun = await post('/api/pair/begin', { code, name });
    $('comparison').textContent = begun.comparison;
    $('comparison-box').hidden = false;
    status('Confirm at your desk…');
    const { options } = await post('/api/pair/options', { pairing: begun.pairing });
    status('Create the passkey…');
    const cred = await navigator.credentials.create(creationOptions(options));
    const credential = {
      id: cred.id,
      rawId: toB64(cred.rawId),
      type: cred.type,
      response: {
        attestationObject: toB64(cred.response.attestationObject),
        clientDataJSON: toB64(cred.response.clientDataJSON),
      },
      extensions: {},
    };
    const done = await post('/api/pair/finish', { pairing: begun.pairing, credential });
    history.replaceState(null, '', '/');
    $('pair').hidden = true;
    $('signin').hidden = false;
    status(`Paired as ${done.device.name}. Sign in to check it works.`);
  } catch (e) {
    history.replaceState(null, '', '/');
    status(`Pairing failed: ${e.message}`);
  }
}

async function signIn() {
  $('signin-go').disabled = true;
  try {
    const begun = await post('/api/signin/begin', {});
    const cred = await navigator.credentials.get(requestOptions(begun.options));
    const credential = {
      id: cred.id,
      rawId: toB64(cred.rawId),
      type: cred.type,
      response: {
        authenticatorData: toB64(cred.response.authenticatorData),
        clientDataJSON: toB64(cred.response.clientDataJSON),
        signature: toB64(cred.response.signature),
        userHandle: cred.response.userHandle ? toB64(cred.response.userHandle) : null,
      },
      extensions: {},
    };
    const signed = await post('/api/signin/finish', { challenge: begun.challenge, credential });
    connect(signed.token);
  } catch (e) {
    status(`Sign-in failed: ${e.message}`);
  } finally {
    $('signin-go').disabled = false;
  }
}

function connect(token) {
  const ws = new WebSocket(`wss://${location.host}/api/ws`);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'signIn', token }));
  ws.onmessage = (event) => {
    const m = JSON.parse(event.data);
    if (m.type === 'signedIn') ws.send(JSON.stringify({ type: 'whoami' }));
    if (m.type === 'whoami') {
      $('device').textContent = m.device ? m.device.name : '?';
      $('ends').textContent = `This sign-in ends within ${Math.round(m.endsInSeconds / 60)} minutes.`;
      $('signin').hidden = true;
      $('signed-in').hidden = false;
      status('');
    }
  };
  ws.onclose = (event) => {
    $('signed-in').hidden = true;
    $('signin').hidden = false;
    status(event.reason ? `Signed out: ${event.reason}` : 'Signed out.');
  };
  $('signout').onclick = () => ws.send(JSON.stringify({ type: 'signOut' }));
}

const code = new URLSearchParams(location.hash.slice(1)).get('pair');
if (code) {
  $('pair').hidden = false;
  $('pair-go').onclick = () => pair(code);
} else {
  $('signin').hidden = false;
}
$('signin-go').onclick = signIn;

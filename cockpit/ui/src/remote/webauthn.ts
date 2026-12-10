// Browser WebAuthn (passkeys with user verification) and Web Push subscription helpers.

export function b64ToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  const bin = atob(padded);
  const buf = new ArrayBuffer(bin.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function bytesToB64(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Register a new passkey during pairing (UV required). */
export async function createPasskey(rawOptions: { publicKey: Record<string, unknown> }): Promise<Record<string, unknown>> {
  const pk = rawOptions.publicKey as Record<string, any>;
  const publicKey = {
    ...pk,
    challenge: b64ToBytes(pk.challenge),
    user: { ...pk.user, id: b64ToBytes(pk.user.id) },
    excludeCredentials: (pk.excludeCredentials ?? []).map((c: any) => ({ ...c, id: b64ToBytes(c.id) })),
    authenticatorSelection: {
      ...(pk.authenticatorSelection ?? {}),
      userVerification: 'required',
    },
  } as unknown as PublicKeyCredentialCreationOptions;
  const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Passkey registration was cancelled.');
  const resp = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: bytesToB64(cred.rawId),
    type: cred.type,
    extensions: cred.getClientExtensionResults(),
    response: {
      attestationObject: bytesToB64(resp.attestationObject),
      clientDataJSON: bytesToB64(resp.clientDataJSON),
      transports: typeof resp.getTransports === 'function' ? resp.getTransports() : undefined,
    },
  };
}

/** Sign a WebAuthn challenge for sign-in or an action-bound re-check (UV required). */
export async function getPasskey(rawOptions: { publicKey: Record<string, unknown> }): Promise<Record<string, unknown>> {
  const pk = rawOptions.publicKey as Record<string, any>;
  const publicKey: PublicKeyCredentialRequestOptions = {
    ...pk,
    challenge: b64ToBytes(pk.challenge),
    allowCredentials: (pk.allowCredentials ?? []).map((c: any) => ({ ...c, id: b64ToBytes(c.id) })),
    userVerification: 'required',
  };
  const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Passkey unlock was cancelled.');
  const resp = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: bytesToB64(cred.rawId),
    type: cred.type,
    extensions: cred.getClientExtensionResults(),
    response: {
      authenticatorData: bytesToB64(resp.authenticatorData),
      clientDataJSON: bytesToB64(resp.clientDataJSON),
      signature: bytesToB64(resp.signature),
      userHandle: resp.userHandle ? bytesToB64(resp.userHandle) : null,
    },
  };
}

export interface BrowserPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Subscribe this PWA to Web Push using the desk's VAPID public key. */
export async function subscribeBrowserPush(vapidPublicKey: string): Promise<BrowserPushSubscription> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('Push notifications are not supported in this browser. On iPhone, add Vantage to your Home Screen first.');
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Notification permission was not granted.');
  }
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: b64ToBytes(vapidPublicKey),
    });
  }
  const p256dh = sub.getKey('p256dh');
  const auth = sub.getKey('auth');
  if (!p256dh || !auth) throw new Error('Browser did not return push encryption keys.');
  return {
    endpoint: sub.endpoint,
    p256dh: bytesToB64(p256dh),
    auth: bytesToB64(auth),
  };
}

export async function unsubscribeBrowserPush(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) await sub.unsubscribe();
}

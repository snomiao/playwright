/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// `rech setup` asks for the token in the address of the status page: status.html?setup=<port>.<hash>. The other side, and
// why each step is as it is: token-handover.ts in rechrome. Both have to agree on every byte that is hashed here.

const PROTOCOL = 'rech-setup-1';
const TIMEOUT_MS = 10_000;
// The same list as in cleanName() of token-handover.ts. A name with one of these is refused, not cleaned: setup has
// hashed the name as it is.
const NOT_IN_NAMES = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;
const NAME_LENGTH = 64;

export type SetupAddress = { port: number; hash: string };
export type SetupRequest = {
  computer: string;
  profile: string;
  /** As the terminal shows it: "123 456". */
  code: string;
  /** Seals the token for this one setup, and sends it. */
  allow(token: string): Promise<void>;
};

/** What the address asks for. `undefined`: nothing. `null`: something that no setup writes. */
export function setupAddress(search: string): SetupAddress | null | undefined {
  const value = new URLSearchParams(search).get('setup');
  if (value === null)
    return undefined;
  const [, port, hash] = /^(\d{1,5})\.([\w-]{43})$/.exec(value) ?? [];
  return hash && +port > 0 && +port < 65536 ? { port: +port, hash } : null;
}

const bytesOf = (text: string) => new TextEncoder().encode(text);
const encode = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
const decode = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const hashOf = (...parts: string[]) => crypto.subtle.digest('SHA-256', bytesOf([PROTOCOL, ...parts].join('\n')));
const isName = (name: unknown): name is string =>
  typeof name === 'string' && !!name && [...name].length <= NAME_LENGTH && !NOT_IN_NAMES.test(name);

async function post(port: number, path: string, body: object): Promise<Response> {
  const response = await fetch(`http://127.0.0.1:${port}/handover/${path}`, {
    method: 'POST',
    body: JSON.stringify(body), // as text/plain, so that Chrome doesn't ask first whether it may
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok)
    throw new Error(`Setup answered ${response.status}`);
  return response;
}

/** Asks setup who it is. Throws when nobody is there, or when it isn't the setup that made the address. */
export async function openSetupRequest({ port, hash }: SetupAddress): Promise<SetupRequest> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const page = encode(await crypto.subtle.exportKey('raw', keys.publicKey));
  const { setup, computer, profile } = await (await post(port, 'hello', { page })).json();
  if (typeof setup !== 'string' || !isName(computer) || !isName(profile))
    throw new Error('Not an answer of setup');
  // Before anything is shown: the address has promised the key and both names, when setup didn't know our key yet.
  if (encode(await hashOf(setup, computer, profile)) !== hash)
    throw new Error('Another setup than the one in the address');
  const setupKey = await crypto.subtle.importKey('raw', decode(setup), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const transcript = await hashOf(setup, page, computer, profile);
  const code = String(new DataView(transcript).getUint32(0) % 1_000_000).padStart(6, '0');

  return {
    computer,
    profile,
    code: `${code.slice(0, 3)} ${code.slice(3)}`,
    allow: async token => {
      const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: setupKey }, keys.privateKey, 256);
      const key = await crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: transcript, info: bytesOf(`${PROTOCOL} token`) },
          await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']),
          { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytesOf(JSON.stringify({ token })));
      await post(port, 'answer', { page, iv: encode(iv), sealed: encode(sealed) });
    },
  };
}

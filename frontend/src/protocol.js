import { ml_kem768 as kem } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 as dsa } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { bytesToHex, concatBytes, randomBytes, utf8ToBytes as utf8 } from '@noble/hashes/utils.js';

const VERSION = 'pqchat/v1/';
const label = (name) => utf8(VERSION + name);
const signedPrekeyDigest = (key) => sha256(concatBytes(label('spk-binding'), key));
const transcript = (spkCt, opkCt, ephemeral) =>
  concatBytes(label('ake-transcript'), spkCt, opkCt, ephemeral);
const initialRoot = (first, second) =>
  hkdf(sha256, concatBytes(first, second), label('spk-binding'), label('ake-root-key'), 32);
const identityKey = (root) =>
  hkdf(sha256, root, label('spk-binding'), label('ake-identity-payload'), 32);

export const clientId = () => bytesToHex(randomBytes(16));
function encode(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16384)));
  }
  return btoa(chunks.join(''));
}

function decode(value) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(value);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
const fingerprint = (value) => bytesToHex(sha256(decode(value))).toUpperCase().match(/.{4}/g).join(' ');
export const safetyNumber = (me, peer) => {
  const ordered = [me, peer].sort().map(decode);
  return bytesToHex(sha256(concatBytes(label('safety-number'), ...ordered)))
    .toUpperCase().match(/.{4}/g).join(' ');
};
export { fingerprint };
export const textSize = (value) => utf8(value).length;

async function aes(operation, key, iv, aad, payload) {
  const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, [operation]);
  return new Uint8Array(await crypto.subtle[operation](
    { name: 'AES-GCM', iv, additionalData: aad }, cryptoKey, payload,
  ));
}

export function generatePrekeys(count) {
  return Object.fromEntries(Array.from({ length: count }, () => {
    const pair = kem.keygen();
    return [encode(pair.publicKey), pair.secretKey];
  }));
}

export function createDevice(count) {
  const identity = dsa.keygen();
  const signed = kem.keygen();
  const prekeys = generatePrekeys(count);
  return {
    bundle: {
      identity_key: encode(identity.publicKey),
      signed_prekey: encode(signed.publicKey),
      signed_prekey_signature: encode(dsa.sign(signedPrekeyDigest(signed.publicKey), identity.secretKey)),
      one_time_prekeys: Object.keys(prekeys),
    },
    identitySecret: identity.secretKey,
    signedSecret: signed.secretKey,
    prekeys,
    unpublished: [],
  };
}

function chain(key) {
  return { key, index: 0 };
}

function rotate(root, secret, stage, sendsFirst) {
  const output = hkdf(sha256, secret, root, label(stage), 96);
  const first = chain(output.slice(32, 64));
  const second = chain(output.slice(64, 96));
  return {
    root: output.slice(0, 32),
    send: sendsFirst ? first : second,
    receive: sendsFirst ? second : first,
  };
}

export async function initiate(device, bundle) {
  const identity = decode(bundle.identity_key);
  const signed = decode(bundle.signed_prekey);
  if (!dsa.verify(decode(bundle.signed_prekey_signature), signedPrekeyDigest(signed), identity)) {
    throw new Error('The recipient’s signed key could not be verified.');
  }

  const first = kem.encapsulate(signed);
  const second = kem.encapsulate(decode(bundle.opk_public));
  const root = initialRoot(first.sharedSecret, second.sharedSecret);
  const own = kem.keygen();
  const proof = transcript(first.cipherText, second.cipherText, own.publicKey);
  const publicKey = decode(device.bundle.identity_key);
  const length = new Uint8Array(2);
  new DataView(length.buffer).setUint16(0, publicKey.length);
  const payload = concatBytes(length, publicKey, dsa.sign(proof, device.identitySecret));
  const iv = randomBytes(12);
  const encrypted = await aes('encrypt', identityKey(root), iv, proof, payload);

  return {
    handshake: {
      ct_spk: encode(first.cipherText),
      ct_opk: encode(second.cipherText),
      opk_public: bundle.opk_public,
      kem_ephemeral_pk: encode(own.publicKey),
      encrypted_identity: encode(concatBytes(iv, encrypted)),
    },
    state: { ...rotate(root, sha256(proof), 'bootstrap', true), round: 0, own, peer: null, last: null },
  };
}

export async function respond(device, handshake, expectedIdentity) {
  const secret = device.prekeys[handshake.opk_public];
  if (!secret) throw new Error('The one-time key for this chat is missing from this browser.');
  const spkCt = decode(handshake.ct_spk);
  const opkCt = decode(handshake.ct_opk);
  const peer = decode(handshake.kem_ephemeral_pk);
  const proof = transcript(spkCt, opkCt, peer);
  const root = initialRoot(kem.decapsulate(spkCt, device.signedSecret), kem.decapsulate(opkCt, secret));
  const encrypted = decode(handshake.encrypted_identity);
  const payload = await aes('decrypt', identityKey(root), encrypted.slice(0, 12), proof, encrypted.slice(12));
  const keyLength = new DataView(payload.buffer).getUint16(0);
  const senderKey = payload.slice(2, 2 + keyLength);
  const signature = payload.slice(2 + keyLength);
  if (encode(senderKey) !== expectedIdentity || !dsa.verify(signature, proof, senderKey)) {
    throw new Error('The sender’s identity could not be verified.');
  }

  return { ...rotate(root, sha256(proof), 'bootstrap', false), round: 0, own: null, peer, last: null };
}

function advance({ key, index }) {
  const n = index + 1;
  const messageKey = hmac(sha256, key, Uint8Array.of(1));
  const next = hmac(sha256, key, Uint8Array.of(2));
  const material = hkdf(sha256, messageKey, undefined, label('message/' + n), 44);
  return { next: { key: next, index: n }, key: material.slice(0, 32), iv: material.slice(32) };
}

function aad(header) {
  const counters = new Uint8Array(8);
  const view = new DataView(counters.buffer);
  view.setUint32(0, header.chain_round);
  view.setUint32(4, header.n);
  return concatBytes(
    label('header'), header.kem_ct ? decode(header.kem_ct) : new Uint8Array(),
    decode(header.kem_pk), counters,
  );
}

export async function encrypt(state, payload) {
  let kemCt = null;
  if (state.last !== 'send' && state.peer) {
    const step = kem.encapsulate(state.peer);
    kemCt = encode(step.cipherText);
    state = {
      ...state, ...rotate(state.root, step.sharedSecret, 'root-ratchet', true),
      round: state.round + 1, own: kem.keygen(),
    };
  }
  const step = advance(state.send);
  const header = {
    kem_ct: kemCt, kem_pk: encode(state.own.publicKey), chain_round: state.round, n: step.next.index,
  };
  const ciphertext = await aes('encrypt', step.key, step.iv, aad(header), payload);
  return { wire: { header, ciphertext: encode(ciphertext) }, next: { ...state, send: step.next, last: 'send' } };
}

export async function decrypt(state, wire) {
  const { header } = wire;
  const peer = decode(header.kem_pk);
  if (header.kem_ct) {
    if (!state.own || header.chain_round !== state.round + 1 || header.n !== 1) {
      throw new Error('Unexpected KEM ratchet step.');
    }
    const secret = kem.decapsulate(decode(header.kem_ct), state.own.secretKey);
    state = {
      ...state, ...rotate(state.root, secret, 'root-ratchet', false),
      round: state.round + 1, own: null, peer,
    };
  } else if (!state.peer || header.kem_pk !== encode(state.peer)) {
    throw new Error('Unexpected ratchet public key.');
  }
  const step = advance(state.receive);
  if (header.chain_round !== state.round || header.n !== step.next.index) {
    throw new Error('Unexpected message order.');
  }
  const plaintext = await aes('decrypt', step.key, step.iv, aad(header), decode(wire.ciphertext));
  return { payload: plaintext, next: { ...state, receive: step.next, last: 'receive' } };
}

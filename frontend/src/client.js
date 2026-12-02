import { clientId, createDevice, decrypt, encrypt, generatePrekeys, initiate, respond, textSize } from './protocol.js';
import { decodeContent, encodeContent, giphyContent, MAX_TEXT, REACTIONS } from './message-content.js';

const OPK_TARGET = 12;
let dbPromise;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, { username, method = 'GET', body, timeout = 10000 } = {}) {
  let response;
  try {
    response = await fetch('/api' + path, {
      method,
      headers: {
        'X-Lattice-Groups': '1',
        ...(username && { 'X-Chat-User': username }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, 'Can’t reach the relay. Check your connection and try again.');
  }
  if (response.status === 204) return;
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, result?.detail ?? 'The relay returned an error.');
  if (result === null) throw new ApiError(0, 'Couldn’t finish reading the relay’s response.');
  return result;
}

function storage() {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('lattice-chat', 3);
    request.onupgradeneeded = (event) => {
      if (event.oldVersion < 1) {
        request.result.createObjectStore('devices');
        request.result.createObjectStore('chats').createIndex('queuedBy', 'queuedBy');
      }
      if (event.oldVersion < 2) request.result.createObjectStore('media');
      if (event.oldVersion < 3) request.result.createObjectStore('groups').createIndex('queuedBy', 'queuedBy');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); dbPromise = undefined; };
      resolve(db);
    };
    request.onblocked = () => reject(new Error('Close any older Lattice tabs, then reload this page.'));
    request.onerror = () => reject(new Error('Browser storage is unavailable. Check your privacy settings.'));
  });
  return dbPromise;
}

async function read(store, key) {
  const db = await storage();
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Couldn’t read keys or history from this browser.'));
  });
}

async function save(...records) {
  const db = await storage();
  const stores = [...new Set(records.map(([store]) => store))];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite', { durability: 'strict' });
    tx.oncomplete = resolve;
    tx.onabort = () => reject(new Error('Couldn’t save chat data in this browser.'));
    for (const [store, key, value] of records) {
      const record = store === 'chats' || store === 'groups'
        ? { ...value, queuedBy: value.pending ? key[0] : undefined } : value;
      tx.objectStore(store).put(record, key);
    }
  });
}

function lock(username, work) {
  if (!globalThis.isSecureContext || !navigator.locks || !crypto.subtle) {
    throw new Error('Open Lattice over HTTPS or localhost in a current browser to set up your keys.');
  }
  return navigator.locks.request('lattice/' + username, work);
}

async function deviceFor({ username, identity_key }) {
  const device = await read('devices', username);
  if (device?.bundle.identity_key !== identity_key) {
    throw new Error('This account’s keys are missing here. Sign in using the original browser and address.');
  }
  return device;
}

export async function authenticate(mode, username, password) {
  return lock(username, async () => {
    let body = { username, password };
    if (mode === 'register') {
      let device = await read('devices', username);
      if (!device) {
        device = createDevice(OPK_TARGET);
        await save(['devices', username, device]);
      }
      body = { ...body, ...device.bundle };
    }
    const profile = await api('/' + mode, { method: 'POST', body });
    try {
      await deviceFor(profile);
    } catch (error) {
      await signOut(profile.username);
      throw error;
    }
    return profile;
  });
}

export async function currentAccount() {
  try {
    const profile = await api('/me');
    await lock(profile.username, async () => {
      try {
        await deviceFor(profile);
      } catch (error) {
        await signOut(profile.username);
        throw error;
      }
    });
    return profile;
  } catch (error) {
    if (error.status === 401) return null;
    throw error;
  }
}

export async function signOut(username) {
  try {
    await api('/logout', { username, method: 'POST' });
  } catch (error) {
    if (error.status !== 401) throw error;
  }
}

export const searchUsers = (profile, q) => api('/users?avatars=true&q=' + encodeURIComponent(q), profile);
export const giphyConfig = (profile) => api('/giphy/config', profile);
export const saveAvatar = (profile, groupId, image) => api(
  groupId ? '/groups/' + groupId + '/avatar' : '/me/avatar',
  { ...profile, method: 'POST', body: { image } },
);
const chatPath = (peer) => '/chats/' + encodeURIComponent(peer);

async function refreshPrekeys(profile, available) {
  const device = await deviceFor(profile);
  if (!device.unpublished.length && available < OPK_TARGET / 2) {
    const pairs = generatePrekeys(OPK_TARGET - available);
    Object.assign(device.prekeys, pairs);
    device.unpublished = Object.keys(pairs);
    await save(['devices', profile.username, device]);
  }
  if (device.unpublished.length) {
    await api('/prekeys', {
      ...profile, method: 'POST', body: { one_time_prekeys: device.unpublished },
    });
    device.unpublished = [];
    await save(['devices', profile.username, device]);
  }
}

async function queuedKeys(storeName, username) {
  const db = await storage();
  return new Promise((resolve, reject) => {
    const store = db.transaction(storeName).objectStore(storeName);
    const request = store.index('queuedBy').getAllKeys(username);
    request.onsuccess = () => resolve(request.result.map(([, peer]) => peer));
    request.onerror = () => reject(new Error('Couldn’t read queued messages from this browser.'));
  });
}

export const queuedPeers = (username) => queuedKeys('chats', username);
export const queuedGroups = (username) => queuedKeys('groups', username);

export async function listChats(profile) {
  return lock(profile.username, async () => {
    const { chats, groups, prekeys, avatar_version } = await api('/chats', profile);
    await refreshPrekeys(profile, prekeys);
    return { chats, groups, avatar_version };
  });
}

function settledChat(remote, state) {
  return {
    startId: remote.start_id, peerIdentity: remote.peer_identity, state, seq: 0,
    history: [], pending: null,
  };
}

async function acceptChat(profile, remote, local) {
  const key = [profile.username, remote.peer];
  if (local?.state) {
    if (local.startId !== remote.start_id || local.peerIdentity !== remote.peer_identity) {
      throw new Error('The conversation’s identity changed. Messages are paused.');
    }
    return local;
  }

  if (remote.initiator === profile.username) {
    const staged = local?.opening;
    if (!staged || staged.body.start_id !== remote.start_id ||
        staged.body.peer_identity !== remote.peer_identity ||
        staged.body.handshake.encrypted_identity !== remote.handshake.encrypted_identity) {
      throw new Error('The keys used to start this conversation are missing in this browser.');
    }
    const chat = settledChat(remote, staged.state);
    await save(['chats', key, chat]);
    return chat;
  }

  const device = await deviceFor(profile);
  let state;
  try {
    state = await respond(device, remote.handshake, remote.peer_identity);
  } catch {
    throw new Error('Couldn’t verify this chat invitation with the keys in this browser.');
  }
  delete device.prekeys[remote.handshake.opk_public];
  const chat = settledChat(remote, state);
  await save(['devices', profile.username, device], ['chats', key, chat]);
  return chat;
}

export async function startChat(profile, peer) {
  return lock(profile.username, async () => {
    const { chats } = await api('/chats', profile);
    return ensurePair(profile, peer, chats.find((chat) => chat.peer === peer), true);
  });
}

async function ensurePair(profile, peer, existing, listed) {
  const key = [profile.username, peer];
  let local = await read('chats', key);
  if (existing) {
    await acceptChat(profile, existing, local);
    return listed && !existing.listed ? api(chatPath(peer) + '/show', { ...profile, method: 'POST' }) : existing;
  }
  if (local?.state) throw new Error('This conversation is missing from the relay.');

  for (let attempt = 0; attempt < 3; attempt++) {
    if (!local?.opening) {
      const device = await deviceFor(profile);
      const bundle = await api('/users/' + encodeURIComponent(peer) + '/bundle', profile);
      const { state, handshake } = await initiate(device, bundle);
      local = { opening: { state, body: { start_id: clientId(), peer_identity: bundle.identity_key, handshake } } };
      await save(['chats', key, local]);
    }
    let remote;
    try {
      remote = await api(chatPath(peer), { ...profile, method: 'POST', body: { ...local.opening.body, listed } });
    } catch (error) {
      if (error.status !== 409 || attempt === 2) throw error;
      local = null;
      continue;
    }
    await acceptChat(profile, remote, local);
    return remote;
  }
}

const messagePath = (peer) => chatPath(peer) + '/messages';
const sameWire = (left, right) => left.ciphertext === right.ciphertext &&
  ['kem_ct', 'kem_pk', 'chain_round', 'n'].every((field) => left.header[field] === right.header[field]);
const queuedContent = (pending) => pending.content ?? { text: pending.text };
const chatResult = (local) => {
  const content = local.pending ? queuedContent(local.pending) : null;
  return { history: local.history, queued: content?.reaction ? null : content, busy: Boolean(content), seq: local.seq };
};

export const readAttachment = (username, peer, seq) => read('media', [username, peer, seq]);

const groupPath = (id) => '/groups/' + id;

export function readProtocolTrace(profile, chat, query) {
  const path = chat.id ? groupPath(chat.id) : chatPath(chat.peer);
  return api(path + '/protocol?' + new URLSearchParams(query), profile);
}

function sendReceipt(profile, remote, delivered, read = 0) {
  const path = remote.id ? groupPath(remote.id) : chatPath(remote.peer);
  return api(path + '/receipt', { ...profile, method: 'POST', body: { delivered, read } });
}

export function markRead(profile, remote, seq) {
  return sendReceipt(profile, remote, seq, seq);
}

function emptyGroup() {
  return { events: new Map(), pending: null };
}

function addGroupEvent(local, event, content, key, media) {
  const { text, attachment, blob, reaction, group, giphy, forwarded } = content;
  const previous = local.events.get(event.seq);
  if (previous && previous.messageId !== group.messageId) throw new Error('Conflicting group messages.');
  if (local.roster && local.roster !== group.roster) throw new Error('This group’s membership changed.');
  local.roster = group.roster;
  if (blob) media.push(['media', [...key, event.seq], blob]);
  local.events.set(event.seq, { ...event, text, attachment, giphy, forwarded, reaction, messageId: group.messageId });
}

function applyReaction(message, sender, emoji) {
  if (!message) return;
  message.reactions ??= new Map();
  if (emoji === null) message.reactions.delete(sender);
  else message.reactions.set(sender, emoji);
}

async function receivePages(profile, peer, local) {
  const key = [profile.username, peer];
  for (;;) {
    const page = await api(messagePath(peer) + '?after=' + local.seq, { ...profile, timeout: 45000 });
    const media = [];
    const groups = new Map();
    for (const event of page.messages) {
      if (event.seq !== local.seq + 1) throw new Error('A message is missing from the relay.');
      const pending = local.pending;
      let content;
      if (event.sender === profile.username) {
        if (event.group_id) {
          const staged = local.groupPending;
          if (staged?.groupId !== event.group_id || staged.id !== event.message_id ||
              staged.after !== local.seq || !sameWire(event.wire, staged.wire)) {
            throw new Error('An outgoing group message does not match this browser’s keys.');
          }
          local.state = staged.next;
          local.groupPending = null;
          local.seq = event.seq;
          continue;
        }
        if (event.message_id !== pending?.id || pending.after !== local.seq || !sameWire(event.wire, pending.wire)) {
          throw new Error('An outgoing message does not match this browser’s keys.');
        }
        content = queuedContent(pending);
        local.state = pending.next;
        local.pending = null;
      } else {
        if (event.sender !== peer) throw new Error('Unexpected message sender.');
        let decoded;
        try {
          decoded = await decrypt(local.state, event.wire);
        } catch {
          throw new Error('A message failed verification. Chat is paused.');
        }
        local.state = decoded.next;
        try {
          content = decodeContent(decoded.payload);
        } catch {
          content = { text: 'Unsupported message' };
        }
        if (pending?.id) local.pending = { content: queuedContent(pending) };
        local.groupPending = null;
      }
      local.seq = event.seq;
      const { reaction, attachment, blob, text, group, giphy, forwarded } = content;
      if (event.group_id || group) {
        if (!group || group.id !== event.group_id || group.messageId !== event.message_id ||
            !Number.isSafeInteger(event.group_seq) || event.group_seq < 1) {
          throw new Error('A group message’s routing did not match its encrypted contents.');
        }
        const channel = 'group:' + group.id;
        const groupKey = [profile.username, channel];
        let record = groups.get(channel);
        if (!record) {
          record = await read('groups', groupKey) ?? emptyGroup();
          groups.set(channel, record);
        }
        addGroupEvent(record, { seq: event.group_seq, sent: event.sent, sender: peer }, content, groupKey, media);
        continue;
      }
      if (reaction) {
        applyReaction(local.history.find((item) => item.seq === reaction.target), event.sender, reaction.emoji);
      } else {
        if (blob) media.push(['media', [...key, event.seq], blob]);
        local.history.push({ seq: event.seq, sender: event.sender, sent: event.sent, text, attachment, giphy, forwarded });
      }
    }
    if (page.messages.length) {
      const groupRecords = [...groups].map(([channel, record]) => ['groups', [profile.username, channel], record]);
      await save(['chats', key, local], ...groupRecords, ...media);
    }
    if (local.seq === page.last_seq) return;
    if (local.seq > page.last_seq || !page.messages.length) {
      throw new Error('The relay’s message history is incomplete.');
    }
  }
}

export async function syncChat(profile, remote) {
  return lock(profile.username, async () => {
    const key = [profile.username, remote.peer];
    const local = await acceptChat(profile, remote, await read('chats', key));
    for (let attempt = 0; attempt < 4; attempt++) {
      await receivePages(profile, remote.peer, local);
      if (!local.pending || local.groupPending) break;
      if (!local.pending.id) {
        const encrypted = await encrypt(local.state, await encodeContent(queuedContent(local.pending)));
        local.pending = { ...local.pending, ...encrypted, id: clientId(), after: local.seq };
        await save(['chats', key, local]);
      }
      const { id, after, wire } = local.pending;
      try {
        await api(messagePath(remote.peer), {
          ...profile, method: 'POST',
          body: { message_id: id, after, wire, notify: !queuedContent(local.pending).reaction }, timeout: 45000,
        });
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
    if (local.seq > remote.my_delivered) await sendReceipt(profile, remote, local.seq);
    return chatResult(local);
  });
}

export async function queueMessage(profile, remote, content) {
  if (!content.reaction && ((!content.text.trim() && !content.attachment && !content.giphy) || textSize(content.text) > MAX_TEXT)) {
    throw new Error('Enter up to 8 KB of text, attach a file, or choose a GIF.');
  }
  if (content.giphy && (!giphyContent(content.giphy) || content.attachment)) {
    throw new Error('This GIF can’t be sent.');
  }
  return lock(profile.username, async () => {
    if (remote.id) return queueGroup(profile, remote, content);
    const key = [profile.username, remote.peer];
    const local = await acceptChat(profile, remote, await read('chats', key));
    if (local.pending || local.groupPending) throw new Error('Wait for your queued message to reach the relay.');
    local.pending = { content: toggleReaction(profile, local.history, content) };
    await save(['chats', key, local]);
    return chatResult(local);
  });
}

export async function forwardMessage(profile, source, destination, message) {
  const { text, attachment, giphy } = message;
  const content = { text: text ?? '', forwarded: true };
  if (attachment) {
    const blob = await readAttachment(profile.username, source.peer, message.seq);
    if (!blob) throw new Error('This attachment is missing from this browser.');
    Object.assign(content, { attachment, blob });
  }
  if (giphy) content.giphy = giphy;
  return queueMessage(profile, destination, content);
}

function toggleReaction(profile, history, content) {
  if (!content.reaction) return content;
  const { target, emoji } = content.reaction;
  if (!REACTIONS.includes(emoji)) throw new Error('Choose a reaction.');
  const message = history.find((item) => item.seq === target);
  if (!message) throw new Error('Message not found.');
  const current = message.reactions?.get(profile.username);
  return { reaction: { target, emoji: current === emoji ? null : emoji } };
}

export const createGroup = (profile, name, members, id) => api('/groups', {
  ...profile, method: 'POST', body: { id, name, members },
});

const groupRoster = (remote) => [...remote.members].sort().join(',');

async function localGroup(profile, remote) {
  const local = await read('groups', [profile.username, remote.peer]) ?? emptyGroup();
  if (local.roster && local.roster !== groupRoster(remote)) throw new Error('This group’s membership changed.');
  return local;
}

function groupResult(local) {
  const history = new Map();
  const reactions = [];
  let seq = 0;
  while (local.events.has(seq + 1)) {
    const event = local.events.get(++seq);
    if (event.reaction) reactions.push(event);
    else history.set(event.messageId, { ...event });
  }
  for (const { reaction, sender } of reactions) {
    applyReaction(history.get(reaction.targetId), sender, reaction.emoji);
  }
  const content = local.pending?.content;
  return { history: [...history.values()], queued: content?.reaction ? null : content, busy: Boolean(content), seq };
}

async function queueGroup(profile, remote, content) {
  if ((await queuedGroups(profile.username)).length) {
    throw new Error('Wait for your queued group message to reach the relay.');
  }
  const local = await localGroup(profile, remote);
  const messageId = clientId();
  const roster = groupRoster(remote);
  const history = groupResult(local).history;
  const body = toggleReaction(profile, history, content);
  if (body.reaction) {
    const target = history.find((message) => message.seq === body.reaction.target);
    body.reaction = { targetId: target.messageId, emoji: body.reaction.emoji };
  }
  local.roster = roster;
  local.pending = {
    id: messageId,
    content: { ...body, group: { id: remote.id, messageId, roster } },
  };
  await save(['groups', [profile.username, remote.peer], local]);
  return groupResult(local);
}

async function publishGroup(profile, remote, pending) {
  const { event } = await api(groupPath(remote.id) + '/sent/' + pending.id, profile);
  if (event) return event;

  const { chats } = await api('/chats', profile);
  const pairs = [];
  const copies = [];
  const records = [];
  let payload;
  for (const peer of remote.members) {
    if (peer === profile.username) continue;
    await ensurePair(profile, peer, chats.find((chat) => chat.peer === peer), false);
    const key = [profile.username, peer];
    const local = await read('chats', key);
    await receivePages(profile, peer, local);
    if (local.pending) return null;
    pairs.push({ peer, key, local });
  }
  for (const { peer, key, local } of pairs) {
    if (!local.groupPending) {
      payload ??= await encodeContent(pending.content);
      const encrypted = await encrypt(local.state, payload);
      local.groupPending = { ...encrypted, id: pending.id, groupId: remote.id, after: local.seq };
      records.push(['chats', key, local]);
    }
    const staged = local.groupPending;
    if (staged.id !== pending.id || staged.groupId !== remote.id) {
      throw new Error('Another group message is waiting for this encrypted session.');
    }
    copies.push({ peer, after: staged.after, wire: staged.wire });
  }
  if (records.length) await save(...records);
  try {
    return await api(groupPath(remote.id) + '/messages', {
      ...profile, method: 'POST', timeout: 60000,
      body: { copies, message_id: pending.id, notify: !pending.content.reaction },
    });
  } catch (error) {
    if (error.status !== 409) throw error;
    return null;
  }
}

export async function syncGroup(profile, remote) {
  return lock(profile.username, async () => {
    const key = [profile.username, remote.peer];
    let local = await localGroup(profile, remote);
    if (local.pending) {
      const event = await publishGroup(profile, remote, local.pending);
      local = await localGroup(profile, remote);
      if (event) {
        const media = [];
        addGroupEvent(local, { seq: event.seq, sent: event.sent, sender: profile.username }, local.pending.content, key, media);
        local.pending = null;
        await save(['groups', key, local], ...media);
      }
    }
    const result = groupResult(local);
    if (result.seq > remote.my_delivered) await sendReceipt(profile, remote, result.seq);
    return result;
  });
}

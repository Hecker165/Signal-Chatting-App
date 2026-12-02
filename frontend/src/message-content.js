import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export const MAX_TEXT = 8192;
export const MAX_FILE = 5 * 1024 ** 2;
export const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const prefix = utf8ToBytes('\0lattice/1\n');
const decoder = new TextDecoder('utf-8', { fatal: true });
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const safeName = (value) => value.slice(0, 240).replace(/[\\/\u0000-\u001f\u007f]/g, '_') || 'attachment';

export function giphyUrl(value) {
  if (typeof value !== 'string' || value.length > 1800) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        /^(?:i|media[0-9]*)\.giphy\.com$/.test(url.hostname) && url.pathname.endsWith('.gif')) {
      return url.href;
    }
  } catch {
  }
  return null;
}

export function giphyContent(value) {
  const url = giphyUrl(value?.url);
  if (!url || typeof value.id !== 'string' || !/^[a-z0-9]{1,60}$/i.test(value.id)) return null;
  const title = typeof value.title === 'string' ? value.title.slice(0, 160).trim() : '';
  return { id: value.id, url, title: title || 'GIPHY GIF' };
}

export function attachmentMessage(text, file) {
  if (file.size > MAX_FILE) throw new Error('Choose a file up to 5 MB.');
  const type = imageTypes.has(file.type) ? file.type : 'application/octet-stream';
  return { text, attachment: { name: safeName(file.name), type, size: file.size }, blob: file.slice(0, file.size, type) };
}

export async function encodeContent(content) {
  let metadata;
  if (content.reaction) {
    metadata = { reaction: content.reaction };
  } else if (content.attachment) {
    metadata = { text: content.text, attachment: content.attachment };
  } else {
    const bytes = utf8ToBytes(content.text);
    if (!content.group && !content.giphy && !content.forwarded &&
        !prefix.every((byte, index) => bytes[index] === byte)) return bytes;
    metadata = { text: content.text };
  }
  if (content.group) metadata.group = content.group;
  if (content.giphy) metadata.giphy = content.giphy;
  if (content.forwarded) metadata.forwarded = true;
  const header = concatBytes(prefix, utf8ToBytes(JSON.stringify(metadata) + '\n'));
  return content.blob ? concatBytes(header, new Uint8Array(await content.blob.arrayBuffer())) : header;
}

export function decodeContent(bytes) {
  if (!prefix.every((byte, index) => bytes[index] === byte)) return { text: decoder.decode(bytes) };
  const end = bytes.subarray(0, 64 * 1024).indexOf(10, prefix.length);
  if (end === -1) throw new Error('Invalid message header.');
  const body = bytes.subarray(end + 1);
  const { text, attachment, reaction, group, giphy, forwarded } =
    JSON.parse(decoder.decode(bytes.subarray(prefix.length, end)));
  if (group && (!/^[\da-f]{32}$/.test(group.id) || !/^[\da-f]{32}$/.test(group.messageId) ||
      typeof group.roster !== 'string' || group.roster.length > 150)) {
    throw new Error('Invalid group message.');
  }
  if (reaction && !body.length && (reaction.emoji === null || REACTIONS.includes(reaction.emoji))) {
    if (group && typeof reaction.targetId === 'string' && /^[\da-f]{32}$/.test(reaction.targetId)) {
      return { reaction: { targetId: reaction.targetId, emoji: reaction.emoji }, group };
    }
    if (!group && Number.isSafeInteger(reaction.target) && reaction.target > 0) {
      return { reaction: { target: reaction.target, emoji: reaction.emoji } };
    }
  }
  if (typeof text !== 'string' || utf8ToBytes(text).length > MAX_TEXT) throw new Error('Invalid message text.');
  const flags = { group, forwarded: forwarded === true };
  if (giphy) {
    const gif = giphyContent(giphy);
    if (!gif || attachment || body.length) throw new Error('Invalid GIPHY message.');
    return { ...flags, text, giphy: gif };
  }
  if (attachment && typeof attachment.name === 'string' && body.length === attachment.size && body.length <= MAX_FILE) {
    const type = imageTypes.has(attachment.type) ? attachment.type : 'application/octet-stream';
    return {
      text, attachment: { name: safeName(attachment.name), type, size: body.length },
      blob: new Blob([body], { type }), ...flags,
    };
  }
  if (!attachment && !body.length) return { text, ...flags };
  throw new Error('Invalid attachment.');
}

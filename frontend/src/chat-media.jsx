import React, { useEffect, useRef, useState } from 'react';
import { Check, CheckCheck, Download, File, Smile, SmilePlus } from 'lucide-react';
import { Button } from './components/ui/button';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from './components/ui/popover';
import { readAttachment } from './client';
import { REACTIONS } from './message-content';

const emojiNames = {
  '😀': 'Grinning', '😊': 'Smiling', '😂': 'Tears of joy', '🤣': 'Rolling with laughter',
  '😉': 'Winking', '😍': 'Heart eyes', '😎': 'Sunglasses', '🤔': 'Thinking',
  '😮': 'Surprised', '😢': 'Crying', '😭': 'Sobbing', '😅': 'Nervous laugh',
  '😴': 'Sleeping', '🥹': 'Holding back tears', '🙃': 'Upside down', '😬': 'Grimacing',
  '👋': 'Wave', '👍': 'Thumbs up', '👎': 'Thumbs down', '👏': 'Applause',
  '🙌': 'Raised hands', '🙏': 'Folded hands', '🤝': 'Handshake', '💪': 'Strong arm',
  '❤️': 'Red heart', '🩵': 'Light blue heart', '🎉': 'Party popper', '✨': 'Sparkles',
  '🔥': 'Fire', '⭐': 'Star', '💯': 'One hundred', '✅': 'Check mark',
  '☕': 'Coffee', '🎵': 'Music note', '🌞': 'Sun', '🌙': 'Moon',
  '🚀': 'Rocket', '🌈': 'Rainbow', '🐱': 'Cat', '🐶': 'Dog',
};

function EmojiPopover({ kind, value, onPick, disabled, returnFocus }) {
  const [open, setOpen] = useState(false);
  const isReaction = kind === 'reaction';
  const title = isReaction ? 'Add reaction' : 'Insert emoji';
  const choices = isReaction ? REACTIONS : Object.keys(emojiNames);
  const Icon = isReaction ? SmilePlus : Smile;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button type="button" variant="ghost" size={isReaction ? 'icon-sm' : 'icon-lg'}
        className={isReaction ? 'react-trigger' : 'emoji-trigger'} title={title} aria-label={title} disabled={disabled} />}>
        <Icon />
      </PopoverTrigger>
      <PopoverContent side="top" align={isReaction ? 'end' : 'start'} finalFocus={returnFocus}
        className={isReaction ? 'reaction-popover' : 'emoji-popover'}>
        <PopoverTitle className="sr-only">{title}</PopoverTitle>
        <div className="emoji-grid" aria-label={title}>
          {choices.map((emoji) => (
            <Button key={emoji} type="button" variant="ghost" size="icon-lg" className="emoji-choice"
              aria-label={emojiNames[emoji]} aria-pressed={isReaction ? value === emoji : undefined}
              title={emojiNames[emoji]} onClick={() => { setOpen(false); onPick(emoji); }}>{emoji}</Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ComposerEmoji({ onPick, returnFocus }) {
  return <div className="desktop-emoji"><EmojiPopover onPick={onPick} returnFocus={returnFocus} /></div>;
}

export function MessageReactions({ message, username, disabled, onPick }) {
  const value = message.reactions?.get(username);
  const counts = new Map();
  for (const emoji of message.reactions?.values() ?? []) {
    counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
  }
  return (
    <div className="message-reactions">
      {[...counts].map(([emoji, count]) => (
        <Button key={emoji} type="button" variant="outline" size="xs" className="reaction-pill"
          aria-label={emojiNames[emoji] + ', ' + count} aria-pressed={value === emoji} disabled={disabled}
          onClick={() => onPick(emoji)}>{emoji}{count > 1 && <span>{count}</span>}</Button>
      ))}
      <EmojiPopover kind="reaction" value={value} disabled={disabled} onPick={onPick} />
    </div>
  );
}

export function ReceiptTicks({ seq, delivered, read }) {
  const status = seq <= read ? 'Read' : seq <= delivered ? 'Delivered' : 'Sent';
  const Icon = status === 'Sent' ? Check : CheckCheck;
  return <span className="receipt" data-read={status === 'Read'} title={status}>
    <Icon size={15} aria-hidden="true" /><span className="sr-only">{status}</span>
  </span>;
}

const fileSize = (size) => size < 1024 ? `${size} B` :
  size < 1024 ** 2 ? `${Math.ceil(size / 1024)} KB` : `${(size / 1024 ** 2).toFixed(1)} MB`;

export function GifView({ gif }) {
  return (
    <div className="message-gif">
      <img src={gif.url} alt={gif.title} loading="lazy" decoding="async" referrerPolicy="no-referrer" />
    </div>
  );
}

export function AttachmentView({ attachment, username, peer, seq, pendingBlob }) {
  const target = useRef(null);
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const image = attachment.type.startsWith('image/');

  useEffect(() => {
    let active = true;
    let objectUrl;
    const load = async () => {
      try {
        const blob = pendingBlob ?? await readAttachment(username, peer, seq);
        if (!active) return;
        if (!blob) throw new Error('File missing.');
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      } catch {
        if (active) setFailed(true);
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      load();
    }, { rootMargin: '240px' });
    observer.observe(target.current);
    return () => {
      active = false;
      observer.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [username, peer, seq, pendingBlob]);

  return (
    <div ref={target} className="message-attachment">
      {image && !failed && (
        <div className="attachment-image">{url && <img src={url} alt={attachment.name} onError={() => setFailed(true)} />}</div>
      )}
      <div className="attachment-file">
        <File size={17} aria-hidden="true" />
        <span className="file-label"><strong title={attachment.name}>{attachment.name}</strong>
          <small>{failed && !url ? 'File unavailable' : fileSize(attachment.size)}</small></span>
        {url && <Button variant="ghost" size="icon-sm" nativeButton={false}
          aria-label={'Download ' + attachment.name} render={<a href={url} download={attachment.name} />}>
          <Download />
        </Button>}
      </div>
    </div>
  );
}

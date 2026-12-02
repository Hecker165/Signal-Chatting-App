import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AlertCircle, Bell, Check, ChevronLeft, Forward, LogOut, Paperclip, Plus, Search, Send,
  ShieldCheck, Users, Waypoints, X,
} from 'lucide-react';
import { Alert, AlertDescription } from './components/ui/alert';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { Card, CardContent, CardHeader } from './components/ui/card';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger,
} from './components/ui/dialog';
import { Empty, EmptyDescription } from './components/ui/empty';
import { Input } from './components/ui/input';
import { Label } from './components/ui/label';
import { ScrollArea } from './components/ui/scroll-area';
import { Separator } from './components/ui/separator';
import { Spinner } from './components/ui/spinner';
import { Textarea } from './components/ui/textarea';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './components/ui/tooltip';
import { AttachmentView, ComposerEmoji, GifView, MessageReactions, ReceiptTicks } from './chat-media';
import { AvatarEditor, Face } from './avatars';
import {
  authenticate, createGroup, currentAccount, listChats, markRead, queuedGroups, queuedPeers,
  queueMessage, searchUsers, signOut, startChat, syncChat, syncGroup,
} from './client';
import { DemoModeSetting, MessageEncryption, RatchetTimeline, useDemoMode } from './demo-mode';
import { attachmentMessage, MAX_FILE, MAX_TEXT } from './message-content';
import { clientId, fingerprint, safetyNumber, textSize } from './protocol';
import './style.css';

const ForwardDialog = React.lazy(() => import('./forward-dialog'));
const GifPicker = React.lazy(() => import('./gif-picker'));

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
const dayKey = (timestamp) => new Date(timestamp).toDateString();
const shortTime = (timestamp) => dayKey(timestamp) === dayKey(Date.now())
  ? timeFormat.format(timestamp) : dateFormat.format(timestamp);

function Brand() {
  return <div className="brand"><Waypoints size={20} aria-hidden="true" /><span>Lattice</span></div>;
}

const chatLabel = (chat) => chat.id ? chat.name : '@' + chat.peer;

function ErrorNotice({ children }) {
  if (!children) return null;
  return <Alert variant="destructive" role="alert"><AlertCircle /><AlertDescription>{children}</AlertDescription></Alert>;
}

function IconButton({ label, children, ...props }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button type="button" size="icon-lg" aria-label={label} {...props} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function Auth({ onAccount, initialError }) {
  const [mode, setMode] = useState('login');
  const [error, setError] = useState(initialError);
  const [busy, setBusy] = useState(false);
  const registering = mode === 'register';

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      onAccount(await authenticate(mode, form.get('username').trim().toLowerCase(), form.get('password')));
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-shell">
      <div className="auth-layout">
        <Brand />
        <Card className="auth-card">
          <CardHeader>
            <h1 className="auth-title">{registering ? 'Create an account' : 'Sign in'}</h1>
          </CardHeader>
          <CardContent>
            <form className="auth-form" onSubmit={submit}>
              <div className="field">
                <Label htmlFor="username">Username</Label>
                <Input id="username" name="username" autoComplete="username"
                  autoCapitalize="none" spellCheck={false} required minLength={3} maxLength={24} pattern="[A-Za-z0-9_]{3,24}"
                  title="Use 3 to 24 letters, numbers, or underscores." disabled={busy} />
              </div>
              <div className="field">
                <Label htmlFor="password">Password</Label>
                <Input id="password" name="password" type="password" placeholder={registering ? 'At least 12 characters' : undefined}
                  autoComplete={registering ? 'new-password' : 'current-password'} required minLength={12} maxLength={128} disabled={busy} />
              </div>
              <ErrorNotice>{error}</ErrorNotice>
              <Button size="lg" type="submit" className="auth-submit" disabled={busy}>
                {busy ? <><Spinner /> {registering ? 'Setting up your keys…' : 'Signing in…'}</> : registering ? 'Create account' : 'Sign in'}
              </Button>
            </form>
            <div className="auth-switch">
              <span>{registering ? 'Already have an account?' : 'New to Lattice?'}</span>
              <Button variant="link" type="button" disabled={busy} onClick={() => {
                setError('');
                setMode(registering ? 'login' : 'register');
              }}>{registering ? 'Sign in' : 'Create an account'}</Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </main>
  );
}

function NewChatDialog({ account, open, setOpen, onChat, onSessionEnd }) {
  const [group, setGroup] = useState(false);
  const [name, setName] = useState('');
  const [members, setMembers] = useState([]);
  const [query, setQuery] = useState('');
  const [directory, setDirectory] = useState({ users: [], query: null, error: '' });
  const [starting, setStarting] = useState('');
  const [error, setError] = useState('');
  const groupDraft = useRef(null);

  useEffect(() => {
    if (!open) return;
    let stale = false;
    const term = query.trim();
    const timer = setTimeout(async () => {
      try {
        const users = await searchUsers(account, term);
        if (!stale) setDirectory({ users, query: term, error: '' });
      } catch (error) {
        if (stale) return;
        if (error.status === 401) onSessionEnd();
        else setDirectory({ users: [], query: term, error: error.message });
      }
    }, 160);
    return () => { stale = true; clearTimeout(timer); };
  }, [account, open, query, onSessionEnd]);

  async function select(peer) {
    if (group) {
      setMembers((current) => current.includes(peer) ? current.filter((user) => user !== peer)
        : current.length < 5 ? [...current, peer] : current);
      return;
    }
    setStarting(peer);
    setError('');
    try {
      onChat(await startChat(account, peer));
      changeOpen(false);
    } catch (error) {
      if (error.status === 401) onSessionEnd();
      else setError(error.message);
    } finally {
      setStarting('');
    }
  }

  async function submitGroup(event) {
    event.preventDefault();
    if (!group || starting || !name.trim() || members.length < 2) return;
    setStarting('group');
    setError('');
    const draft = JSON.stringify([name.trim(), [...members].sort()]);
    if (groupDraft.current?.draft !== draft) groupDraft.current = { draft, id: clientId() };
    try {
      onChat(await createGroup(account, name.trim(), members, groupDraft.current.id));
      changeOpen(false);
    } catch (error) {
      if (error.status === 401) onSessionEnd();
      else setError(error.message);
    } finally {
      setStarting('');
    }
  }

  function changeOpen(next) {
    if (!next) {
      setGroup(false);
      setName('');
      setMembers([]);
      groupDraft.current = null;
      setQuery('');
      setError('');
      setDirectory({ users: [], query: null, error: '' });
    }
    setOpen(next);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!starting) changeOpen(next); }}>
      <DialogContent className="directory-dialog">
        <DialogHeader>
          <DialogTitle>New chat</DialogTitle>
          <DialogDescription className="sr-only">Start a direct or group conversation.</DialogDescription>
        </DialogHeader>
        <div className="chat-mode" aria-label="Conversation type">
          <Button type="button" variant={group ? 'ghost' : 'secondary'} aria-pressed={!group} disabled={Boolean(starting)}
            onClick={() => { setGroup(false); setError(''); }}>Direct</Button>
          <Button type="button" variant={group ? 'secondary' : 'ghost'} aria-pressed={group} disabled={Boolean(starting)}
            onClick={() => { setGroup(true); setError(''); }}><Users /> Group</Button>
        </div>
        <form className="directory-form" onSubmit={submitGroup}>
          {group && (
            <div className="field">
              <Label htmlFor="group-name">Group name</Label>
              <Input id="group-name" value={name} maxLength={64} required disabled={Boolean(starting)}
                onChange={(event) => setName(event.target.value)} />
              <p className="member-hint">Choose 2 to 5 other people.</p>
            </div>
          )}
          {group && members.length > 0 && <div className="selected-members">
            {members.map((peer) => <Button key={peer} type="button" size="xs" variant="outline" aria-label={'Remove @' + peer}
              disabled={Boolean(starting)} onClick={() => select(peer)}>@{peer} <X /></Button>)}
          </div>}
          <div className="search-field">
            <Search aria-hidden="true" />
            <Input aria-label="Search usernames" placeholder="Search usernames" value={query} maxLength={24}
              onChange={(event) => setQuery(event.target.value)} disabled={Boolean(starting)} />
          </div>
          <ErrorNotice>{error || directory.error}</ErrorNotice>
          <ScrollArea className="directory-results">
            {directory.query !== query.trim() ? <div className="directory-note"><Spinner /> Finding users…</div>
              : directory.users.length ? directory.users.map(({ username: peer, avatar_version }) => (
                <Button type="button" variant="ghost" className="directory-user" key={peer}
                  aria-pressed={group ? members.includes(peer) : undefined}
                  disabled={Boolean(starting) || (group && members.length >= 5 && !members.includes(peer))}
                  onClick={() => select(peer)}>
                  <Face username={peer} version={avatar_version} /><span>@{peer}</span>
                  {starting === peer && <Spinner />}
                  {group && members.includes(peer) && <Check />}
                </Button>
              )) : !directory.error && <div className="directory-note">{query.trim() ? 'No matching usernames.' : 'No other users yet.'}</div>}
          </ScrollArea>
          {group && <Button type="submit" disabled={Boolean(starting) || members.length < 2 || !name.trim()}>
            {starting && <Spinner />} Create group
          </Button>}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ChatIntro({ hasChats }) {
  return (
    <div className="chat-intro">
      <Empty>
        <EmptyDescription>{hasChats ? 'Select a conversation' : 'Start a new chat to send a message'}</EmptyDescription>
      </Empty>
    </div>
  );
}

const unreadLabel = (count) => count > 99 ? '99+' : count;

function Notifications({ chats, onChat }) {
  const [open, setOpen] = useState(false);
  const unread = chats.filter((chat) => chat.unread > 0);
  const total = unread.reduce((sum, chat) => sum + chat.unread, 0);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button type="button" variant="ghost" size="icon-lg" className="notifications-button"
        title="Notifications" aria-label={total ? `Notifications, ${total} unread messages` : 'Notifications'} />}>
        <Bell />
        {total > 0 && <span className="notification-count" aria-hidden="true">{unreadLabel(total)}</span>}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Notifications</DialogTitle>
          <DialogDescription className="sr-only">Conversations with unread messages.</DialogDescription>
        </DialogHeader>
        {unread.length ? <ScrollArea className="directory-results">
          {unread.map((chat) => <Button key={chat.peer} type="button" variant="ghost" className="directory-user"
            onClick={() => { setOpen(false); onChat(chat); }}>
            <Face username={chat.peer} groupId={chat.id} version={chat.avatar_version} />
            <span className="activity-name">{chatLabel(chat)}</span>
            <Badge variant="secondary">{unreadLabel(chat.unread)} unread</Badge>
          </Button>)}
        </ScrollArea> : <p className="directory-note">No unread messages</p>}
      </DialogContent>
    </Dialog>
  );
}

function Conversation({ account, chat, receipts, detail, onBack, draft, setDraft, onQueued, onSessionEnd, retry,
  onForward, onAvatarSaved, demoMode }) {
  const end = useRef(null);
  const form = useRef(null);
  const textarea = useRef(null);
  const fileInput = useRef(null);
  const reportedRead = useRef(0);
  const reporting = useRef(false);
  const [sending, setSending] = useState(false);
  const [file, setFile] = useState(null);
  const [gif, setGif] = useState(null);
  const [error, setError] = useState('');
  const history = detail?.history;
  const lastSeq = history?.at(-1)?.seq;
  const initialized = useRef(false);
  const queued = detail?.queued;
  const size = textSize(draft);
  const canQueue = Boolean(history && !detail.error && !sending && !detail.busy);
  const canSend = canQueue && Boolean(draft.trim() || file || gif) && size <= MAX_TEXT;

  const reportRead = React.useCallback(async () => {
    if (reporting.current || document.visibilityState !== 'visible' || !document.hasFocus()) return;
    const viewport = end.current?.closest('[data-slot="scroll-area-viewport"]');
    if (!viewport) return;
    const view = viewport.getBoundingClientRect();
    if (view.height === 0) return;
    const incoming = viewport.querySelectorAll('[data-received-seq]');
    const alreadyRead = Math.max(reportedRead.current, receipts.my_read);
    for (let index = incoming.length - 1; index >= 0; index--) {
      const seq = Number(incoming[index].dataset.receivedSeq);
      if (seq <= alreadyRead) return;
      const rect = incoming[index].getBoundingClientRect();
      if (rect.bottom <= view.top) return;
      const visibleHeight = Math.min(rect.bottom, view.bottom) - Math.max(rect.top, view.top);
      if (visibleHeight < Math.min(rect.height / 2, 24)) continue;
      reporting.current = true;
      try {
        await markRead(account, chat, seq);
        reportedRead.current = seq;
      } catch (error) {
        if (error.status === 401) onSessionEnd();
      } finally {
        reporting.current = false;
      }
      return;
    }
  }, [account, chat, receipts.my_read, onSessionEnd]);

  useEffect(() => {
    const viewport = end.current?.closest('[data-slot="scroll-area-viewport"]');
    if (!viewport || !history) return;
    if (!initialized.current || viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 220 || queued) {
      viewport.scrollTop = viewport.scrollHeight;
    }
    initialized.current = true;
  }, [Boolean(history), lastSeq, queued]);

  useEffect(() => {
    reportRead();
  }, [detail, reportRead]);

  useEffect(() => {
    window.addEventListener('focus', reportRead);
    document.addEventListener('visibilitychange', reportRead);
    return () => {
      window.removeEventListener('focus', reportRead);
      document.removeEventListener('visibilitychange', reportRead);
    };
  }, [reportRead]);

  async function submitContent(content) {
    setSending(true);
    setError('');
    try {
      const result = await queueMessage(account, chat, content);
      onQueued(chat.peer, result);
      return true;
    } catch (error) {
      if (error.status === 401) onSessionEnd();
      else setError(error.message);
      return false;
    } finally {
      setSending(false);
    }
  }

  async function send(event) {
    event.preventDefault();
    if (!canSend) return;
    const text = draft.trim();
    const content = file ? attachmentMessage(text, file) : { text, giphy: gif };
    if (await submitContent(content)) {
      setDraft('');
      setFile(null);
      setGif(null);
    }
  }

  function insertEmoji(emoji) {
    const { selectionStart, selectionEnd } = textarea.current;
    const next = draft.slice(0, selectionStart) + emoji + draft.slice(selectionEnd);
    setDraft(next);
    requestAnimationFrame(() => {
      textarea.current?.setSelectionRange(selectionStart + emoji.length, selectionStart + emoji.length);
    });
  }

  return (
    <section className="conversation" aria-label={'Conversation ' + chatLabel(chat)}>
      <header className="conversation-head">
        <Button className="back-button" variant="ghost" size="icon-lg" type="button" aria-label="Back to chats" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <Face username={chat.peer} groupId={chat.id} version={receipts.avatar_version} />
        <h1 className="peer-name">{chatLabel(chat)}</h1>
        {demoMode && <RatchetTimeline account={account} chat={chat} through={detail?.seq ?? 0} onSessionEnd={onSessionEnd} />}
        {chat.id ? <Dialog>
          <DialogTrigger render={<Button type="button" variant="ghost" size="icon-lg" title="Group members" aria-label="Group members" />}>
            <Users />
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{chat.name}</DialogTitle>
              <DialogDescription>{chat.members.length} members</DialogDescription>
            </DialogHeader>
            <AvatarEditor account={account} groupId={chat.id} version={receipts.avatar_version}
              onSaved={(version) => onAvatarSaved(chat.peer, version)} onSessionEnd={onSessionEnd} />
            <ul className="group-members">
              {chat.members.map((member) => <li key={member}>
                <Face username={member} version={receipts.member_avatars?.[member]} />@{member}{member === account.username && ' (you)'}
              </li>)}
            </ul>
          </DialogContent>
        </Dialog> : <Dialog>
          <DialogTrigger render={<Button type="button" variant="ghost" size="icon-lg" title="Safety number" aria-label="View safety number" />}>
            <ShieldCheck />
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Safety number with @{chat.peer}</DialogTitle>
              <DialogDescription>Compare this number with {chat.peer} in person or through a channel you already trust.</DialogDescription>
            </DialogHeader>
            <p className="fingerprint">{safetyNumber(account.identity_key, chat.peer_identity)}</p>
          </DialogContent>
        </Dialog>}
      </header>
      <ScrollArea className="messages" onScrollCapture={reportRead}>
        <div className="messages-inner" role="log" aria-label="Messages">
          {!history && !detail?.error && <div className="thread-note"><Spinner /> Opening chat…</div>}
          {history?.length === 0 && !queued && (
            <div className="thread-note">No messages yet</div>
          )}
          {history?.map((message, index) => {
            const mine = message.sender === account.username;
            const newDay = index === 0 || dayKey(message.sent) !== dayKey(history[index - 1].sent);
            return (
              <React.Fragment key={message.seq}>
                {newDay && <div className="day-divider"><Separator /><span>{longDate.format(message.sent)}</span><Separator /></div>}
                <div className={'message ' + (mine ? 'mine' : 'theirs')} data-received-seq={mine ? undefined : message.seq}>
                  {chat.id && !mine && <span className="message-sender">@{message.sender}</span>}
                  {message.forwarded && <span className="forwarded-label"><Forward size={13} /> Forwarded</span>}
                  {message.attachment && <AttachmentView attachment={message.attachment}
                    username={account.username} peer={chat.peer} seq={message.seq} />}
                  {message.giphy && <GifView gif={message.giphy} />}
                  {message.text && <p className="message-text">{message.text}</p>}
                  <div className="message-footer">
                    <div className="message-actions">
                      <MessageReactions message={message} username={account.username} disabled={!canQueue}
                        onPick={(emoji) => submitContent({ reaction: { target: message.seq, emoji } })} />
                      <Button type="button" variant="ghost" size="icon-sm" className="forward-trigger"
                        title="Forward message" aria-label="Forward message" onClick={() => onForward(message)}>
                        <Forward />
                      </Button>
                      {demoMode && <MessageEncryption account={account} chat={chat} seq={message.seq} onSessionEnd={onSessionEnd} />}
                    </div>
                    <span className="message-time"><span className="sr-only">{mine ? 'You' : message.sender}, </span>
                      <time dateTime={new Date(message.sent).toISOString()}>{timeFormat.format(message.sent)}</time>
                      {mine && <ReceiptTicks seq={message.seq} delivered={receipts.peer_delivered} read={receipts.peer_read} />}
                    </span>
                  </div>
                </div>
              </React.Fragment>
            );
          })}
          {queued && <div className="message mine">
            {queued.forwarded && <span className="forwarded-label"><Forward size={13} /> Forwarded</span>}
            {queued.attachment && <AttachmentView attachment={queued.attachment} pendingBlob={queued.blob} />}
            {queued.giphy && <GifView gif={queued.giphy} />}
            {queued.text && <p className="message-text">{queued.text}</p>}
            <span className="message-time"><Spinner /> Sending</span>
          </div>}
          <div ref={end} />
        </div>
      </ScrollArea>
      <form className="compose" onSubmit={send} ref={form}>
        <ErrorNotice>{detail?.error || error || (size > MAX_TEXT ? 'This message exceeds 8 KB.' : '')}</ErrorNotice>
        {detail?.error && <Button className="retry" variant="outline" type="button" onClick={retry}>Try again</Button>}
        {file && <div className="compose-file">
          <Paperclip size={15} /><span title={file.name}>{file.name}</span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Remove attachment" onClick={() => setFile(null)}>
            <X />
          </Button>
        </div>}
        {gif && <div className="compose-file selected-gif">
          <img src={gif.url} alt="" referrerPolicy="no-referrer" /><span title={gif.title}>{gif.title}</span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Remove GIF" onClick={() => setGif(null)}><X /></Button>
        </div>}
        <div className="compose-row">
          <input type="file" hidden ref={fileInput} onChange={(event) => {
            const selected = event.currentTarget.files[0];
            event.currentTarget.value = '';
            if (!selected) return;
            setError(selected.size > MAX_FILE ? 'Choose a file up to 5 MB.' : '');
            setFile(selected.size > MAX_FILE ? null : selected);
            if (selected.size <= MAX_FILE) setGif(null);
          }} />
          <IconButton label="Attach an image or file" variant="ghost" className="attach-button"
            onClick={() => fileInput.current.click()}><Paperclip /></IconButton>
          <ComposerEmoji onPick={insertEmoji} returnFocus={textarea} />
          <React.Suspense fallback={<Button type="button" variant="ghost" className="gif-trigger" disabled>GIF</Button>}>
            <GifPicker account={account} onSessionEnd={onSessionEnd} onPick={(selection) => {
              setGif(selection);
              setFile(null);
              setError('');
            }} />
          </React.Suspense>
          <Textarea ref={textarea} rows={1} aria-label="Message" placeholder="Write a message…" value={draft}
            onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (canSend) form.current.requestSubmit();
              }
            }} />
          <Button type="submit" className="send-button" size="icon-lg" disabled={!canSend} aria-label="Send message">
            {sending ? <Spinner /> : <Send />}
          </Button>
        </div>
      </form>
    </section>
  );
}

function Workspace({ account, onSessionEnd }) {
  const [demoMode, toggleDemoMode] = useDemoMode(account);
  const [chats, setChats] = useState([]);
  const [avatarVersion, setAvatarVersion] = useState(account.avatar_version);
  const [active, setActive] = useState(null);
  const [forwarding, setForwarding] = useState(null);
  const [detail, setDetail] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [previews, setPreviews] = useState({});
  const [status, setStatus] = useState('connecting');
  const [error, setError] = useState('');
  const [newChat, setNewChat] = useState(false);
  const [notice, setNotice] = useState(null);
  const unreadBefore = useRef(null);
  const [revision, setRevision] = useState(0);
  const [loggingOut, setLoggingOut] = useState(false);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    let canceled = false;
    let timer;
    function updatePreview(peer, result) {
      const latest = result.history.at(-1);
      if (latest) {
        const text = latest.text || latest.attachment?.name || (latest.giphy ? 'GIF' : 'Message');
        setPreviews((old) => ({
          ...old, [peer]: { cursor: result.seq, sender: latest.sender, text },
        }));
      }
    }
    async function poll() {
      try {
        const { chats: pairs, groups, avatar_version } = await listChats(account);
        if (canceled) return;
        const list = [...pairs.filter((chat) => chat.listed), ...groups].sort((a, b) => b.updated - a.updated);
        const addedUnread = unreadBefore.current && list.find((chat) => chat.peer !== active?.peer &&
          chat.unread > (unreadBefore.current.get(chat.peer) ?? 0));
        if (addedUnread && document.visibilityState === 'visible') setNotice(addedUnread);
        unreadBefore.current = new Map(list.map((chat) => [chat.peer, chat.unread]));
        setChats(list);
        setAvatarVersion(avatar_version);
        setStatus('online');
        setError('');
        if (active && !list.some((chat) => chat.peer === active.peer)) {
          setDetail({ peer: active.peer, error: 'This conversation is missing from the relay.' });
        }
        const queued = new Set([
          ...await queuedPeers(account.username),
          ...await queuedGroups(account.username),
        ]);
        for (const chat of [...pairs, ...groups]) {
          if (canceled) return;
          const { peer } = chat;
          const selected = active?.peer === peer;
          if (!selected && !queued.has(peer) && chat.my_delivered >= chat.last_seq) continue;
          try {
            const result = await (chat.id ? syncGroup(account, chat) : syncChat(account, chat));
            if (canceled) return;
            if (selected) setDetail({ ...result, peer });
            if (chat.id || chat.listed) updatePreview(peer, result);
          } catch (error) {
            if (canceled) return;
            if (error.status === 401) throw error;
            if (error.status === 0) setStatus('offline');
            if (selected) setDetail((old) => ({ ...(old?.peer === peer ? old : null), peer, error: error.message }));
          }
        }
      } catch (error) {
        if (canceled) return;
        if (error.status === 401) {
          onSessionEnd();
          return;
        }
        if (error.status === 0) setStatus('offline');
        if (active) {
          setDetail((old) => ({ ...(old?.peer === active.peer ? old : null), peer: active.peer, error: error.message }));
        } else setError(error.message);
      } finally {
        if (!canceled) timer = setTimeout(poll, 2400);
      }
    }
    poll();
    return () => { canceled = true; clearTimeout(timer); };
  }, [account, active, revision, onSessionEnd]);

  function openChat(chat) {
    setNotice(null);
    setChats((old) => old.some((item) => item.peer === chat.peer) ? old : [chat, ...old]);
    if (active?.peer !== chat.peer) {
      setDetail(null);
      setActive(chat);
    }
  }

  async function logout() {
    setLoggingOut(true);
    try {
      await signOut(account.username);
      onSessionEnd();
    } catch (error) {
      setError(error.message);
      setLoggingOut(false);
    }
  }

  return (
    <main className="app-shell" data-chat-open={Boolean(active)}>
      <aside className="sidebar" aria-label="Chats">
        <header className="sidebar-head">
          <Brand />
          <div className="sidebar-actions">
            <Notifications chats={chats} onChat={openChat} />
            <Button type="button" variant="outline" onClick={() => setNewChat(true)}><Plus /> New chat</Button>
          </div>
        </header>
        {status === 'offline' && <div className="sidebar-notice"><Badge variant="outline">Offline</Badge></div>}
        <div className="sidebar-notice"><ErrorNotice>{error}</ErrorNotice></div>
        <ScrollArea className="chat-list">
          {chats.length ? chats.map((chat) => {
            const preview = previews[chat.peer];
            const lastMessageSeq = chat.id ? chat.last_seq : chat.direct_seq;
            const previewPrefix = preview?.sender === account.username ? 'You: '
              : chat.id && preview ? '@' + preview.sender + ': ' : '';
            return (
              <Button type="button" key={chat.peer} variant="ghost" className="chat-row" onClick={() => openChat(chat)}
                aria-current={active?.peer === chat.peer ? 'true' : undefined}>
                <Face username={chat.peer} groupId={chat.id} version={chat.avatar_version} />
                <span className="chat-row-copy"><span>{chatLabel(chat)}</span><span>
                  {preview && preview.cursor >= lastMessageSeq ? previewPrefix + preview.text
                    : lastMessageSeq ? 'Encrypted messages' : ''}
                </span></span>
                <span className="chat-row-meta">
                  <time dateTime={new Date(chat.updated).toISOString()}>{shortTime(chat.updated)}</time>
                  {chat.unread > 0 && <span className="unread-count" aria-label={chat.unread + ' unread messages'}>
                    {unreadLabel(chat.unread)}
                  </span>}
                </span>
              </Button>
            );
          }) : <div className="sidebar-empty">{status === 'connecting' ? <Spinner /> : 'No conversations yet.'}</div>}
        </ScrollArea>
        <footer className="sidebar-account">
          <Dialog>
            <DialogTrigger render={<Button type="button" variant="ghost" className="profile-trigger" title="Edit profile" aria-label="Edit your profile" />}>
              <Face username={account.username} version={avatarVersion} />
              <strong>@{account.username}</strong>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader><DialogTitle>Your profile</DialogTitle>
                <DialogDescription>@{account.username}</DialogDescription>
              </DialogHeader>
              <AvatarEditor account={account} version={avatarVersion} onSaved={setAvatarVersion} onSessionEnd={onSessionEnd} />
              <DemoModeSetting enabled={demoMode} onToggle={toggleDemoMode} />
              <h3 className="profile-key-label">Identity key fingerprint</h3>
              <p className="fingerprint">{fingerprint(account.identity_key)}</p>
            </DialogContent>
          </Dialog>
          <IconButton label="Sign out" variant="ghost" onClick={logout} disabled={loggingOut}><LogOut /></IconButton>
        </footer>
      </aside>
      <div className="main-panel">
        {active ? <Conversation key={active.peer} account={account} chat={active} demoMode={demoMode}
          receipts={chats.find((chat) => chat.peer === active.peer) ?? active}
          detail={detail?.peer === active.peer ? detail : null}
          onBack={() => { setActive(null); setDetail(null); }}
          draft={drafts[active.peer] ?? ''} setDraft={(value) => setDrafts((old) => ({ ...old, [active.peer]: value }))}
          onQueued={(peer, result) => {
            setDetail((old) => old?.peer === peer ? { ...result, peer } : old);
            refresh();
          }}
          onForward={(message) => setForwarding({ source: active, message })}
          onAvatarSaved={(peer, version) => {
            setChats((current) => current.map((chat) => chat.peer === peer ? { ...chat, avatar_version: version } : chat));
            refresh();
          }}
          onSessionEnd={onSessionEnd} retry={refresh} />
          : <ChatIntro hasChats={chats.length > 0} />}
      </div>
      {notice && <div className="activity-toast">
        <p role="status">New message in <strong>{chatLabel(notice)}</strong></p>
        <Button type="button" variant="outline" size="sm" onClick={() => openChat(notice)}>View</Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Dismiss notification" onClick={() => setNotice(null)}><X /></Button>
      </div>}
      {forwarding && <React.Suspense fallback={null}>
        <ForwardDialog account={account} source={forwarding.source} message={forwarding.message}
          chats={chats} onClose={() => setForwarding(null)} onSessionEnd={onSessionEnd}
          onForwarded={(destination, result) => {
            openChat(destination);
            setDetail({ ...result, peer: destination.peer });
            refresh();
          }} />
      </React.Suspense>}
      <NewChatDialog account={account} open={newChat} setOpen={setNewChat} onChat={openChat} onSessionEnd={onSessionEnd} />
    </main>
  );
}

function App() {
  const [account, setAccount] = useState(undefined);
  const [error, setError] = useState('');
  const endSession = React.useCallback(() => setAccount(null), []);
  useEffect(() => {
    currentAccount().then(setAccount, (error) => { setError(error.message); setAccount(null); });
  }, []);

  if (account === undefined) return <main className="loading-screen"><Brand /><Spinner aria-label="Loading Lattice" /></main>;
  return account ? <Workspace account={account} onSessionEnd={endSession} /> : <Auth onAccount={setAccount} initialError={error} />;
}

createRoot(document.getElementById('root')).render(<TooltipProvider><App /></TooltipProvider>);

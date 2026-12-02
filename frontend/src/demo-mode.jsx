import React, { useEffect, useId, useState } from 'react';
import { ArrowRight, Binary, ChevronDown, FlaskConical, GitBranch, KeyRound, LockKeyhole, ScanLine } from 'lucide-react';
import { Alert, AlertDescription } from './components/ui/alert';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from './components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from './components/ui/dialog';
import { ScrollArea } from './components/ui/scroll-area';
import { Spinner } from './components/ui/spinner';
import { readProtocolTrace } from './client';
import { fingerprint } from './protocol';
import './demo-mode.css';

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const number = new Intl.NumberFormat();
const demoDescription = 'Explore encrypted messages and key changes in your chats.';

export function useDemoMode(account) {
  const key = 'lattice:demo-mode:' + account.username + ':' + account.identity_key;
  const [enabled, setEnabled] = useState(() => {
    try {
      return localStorage.getItem(key) === 'on';
    } catch {
      return false;
    }
  });
  function toggleDemoMode() {
    const next = !enabled;
    setEnabled(next);
    try {
      if (next) localStorage.setItem(key, 'on');
      else localStorage.removeItem(key);
    } catch {
    }
  }
  return [enabled, toggleDemoMode];
}

export function DemoModeSetting({ enabled, onToggle }) {
  const id = useId();
  return (
    <Card size="sm">
      <CardContent className="demo-setting">
        <span className="trace-icon"><FlaskConical size={18} aria-hidden="true" /></span>
        <div>
          <h3 id={id} className="profile-key-label">Demo mode</h3>
          <p id={id + '-description'}>{demoDescription}</p>
        </div>
        <Button type="button" variant="ghost" className="demo-switch" role="switch" aria-checked={enabled}
          aria-labelledby={id} aria-describedby={id + '-description'} onClick={onToggle}>
          <span aria-hidden="true" />
        </Button>
      </CardContent>
    </Card>
  );
}

function useTrace(account, chat, initialQuery, onSessionEnd) {
  const [request, setRequest] = useState({ query: initialQuery });
  const [result, setResult] = useState(null);
  useEffect(() => {
    let canceled = false;
    readProtocolTrace(account, chat, request.query).then((data) => {
      if (canceled) return;
      setResult((previous) => ({
        request,
        data: request.query.before ? { ...data, events: [...previous.data.events, ...data.events] } : data,
      }));
    }, (error) => {
      if (canceled) return;
      if (error.status === 401) onSessionEnd();
      else setResult((previous) => ({ request, error: error.message, data: previous?.data }));
    });
    return () => { canceled = true; };
  }, [account, chat, onSessionEnd, request]);
  const pending = result?.request !== request;
  return {
    data: result?.data, error: pending ? '' : result.error, pending,
    through: request.query.through,
    load: (query) => setRequest({ query }),
    retry: () => setRequest({ query: request.query }),
  };
}

function TraceStatus({ pending, error, retry }) {
  if (error) {
    return (
      <div className="trace-status">
        <Alert variant="destructive" role="alert"><AlertDescription>{error}</AlertDescription></Alert>
        <Button type="button" variant="outline" size="sm" onClick={retry}>Try again</Button>
      </div>
    );
  }
  return pending ? <p className="trace-loading" role="status"><Spinner /> Loading encryption details…</p> : null;
}

function TraceDialog({ icon: Icon, title, description, children }) {
  return (
    <DialogContent className="trace-dialog">
      <DialogHeader className="trace-heading">
        <span className="trace-icon"><Icon size={20} aria-hidden="true" /></span>
        <div>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </div>
      </DialogHeader>
      <ScrollArea className="trace-scroll">
        <div className="trace-body">{children}</div>
      </ScrollArea>
    </DialogContent>
  );
}

function Timestamp({ value }) {
  return <time dateTime={new Date(value).toISOString()}>{dateTime.format(value)}</time>;
}

const setupSteps = [
  ['Authenticate', 'ML-DSA-65 verifies identities. ML-KEM-768 prekeys establish the first shared root.'],
  ['Rotate the root', 'A fresh ML-KEM-768 encapsulation and HKDF-SHA256 reset both directional chains.'],
  ['Advance the chain', 'HMAC-SHA256 advances the chain once per envelope to derive message material.'],
];

const messageSteps = [
  ['Advance the chain', 'HMAC-SHA256 derives a message key and advances the chain key.'],
  ['Derive AES material', 'HKDF-SHA256 expands the message key into a 256-bit AES key and a 96-bit nonce.'],
  ['Seal the envelope', 'AES-256-GCM encrypts the payload and authenticates the ratchet header.'],
];

function TraceSteps({ title, steps }) {
  return (
    <Card size="sm" className="trace-flow">
      <CardHeader><CardTitle>{title}</CardTitle></CardHeader>
      <CardContent>
        <ol className="trace-flow-steps">
          {steps.map(([step, explanation], index) => (
            <li key={step}>
              {index > 0 && <ArrowRight className="trace-flow-arrow" size={14} aria-hidden="true" />}
              <strong>{step}</strong>
              <p>{explanation}</p>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

function WireValue({ label, value, format }) {
  return (
    <div className="trace-wire-value">
      <dt>{label}{format && <Badge variant="outline">{format}</Badge>}</dt>
      <dd><code>{value}</code></dd>
    </div>
  );
}

function MessageEnvelope({ envelope, outgoing }) {
  const { round, index, pair_seq, root_ratchet, ciphertext_preview, ciphertext_bytes } = envelope;
  return (
    <>
      <Card size="sm" className="trace-envelope">
        <CardHeader className="trace-envelope-heading">
          <CardTitle>{outgoing ? 'Sent to' : 'Received from'} @{envelope.peer}</CardTitle>
          <Badge variant={root_ratchet ? 'default' : 'secondary'}>
            {root_ratchet ? <><GitBranch /> Root rotation</> : 'Chain step'}
          </Badge>
        </CardHeader>
        <CardContent>
          <dl className="trace-metrics">
            <div><dt>Root round</dt><dd>{number.format(round)}</dd></div>
            <div><dt>Chain index</dt><dd>{number.format(index)}</dd></div>
            <div><dt>Pair sequence</dt><dd>{number.format(pair_seq)}</dd></div>
          </dl>
          <p className="trace-note">
            {root_ratchet ? 'A fresh ML-KEM-768 encapsulation rotated the root and reset both chains before this message.'
              : round === 0 ? 'The message advanced the chain established by the initial key exchange.'
                : 'The message advanced its directional chain in the current root round.'}
          </p>
        </CardContent>
      </Card>
      <Card size="sm" className="trace-wire">
        <CardHeader><CardTitle>Wire data</CardTitle></CardHeader>
        <CardContent>
          <dl className="trace-wire-grid">
            <WireValue label={ciphertext_bytes * 2 > ciphertext_preview.length ? 'Ciphertext preview' : 'Ciphertext'}
              format={number.format(ciphertext_bytes) + ' bytes'}
              value={ciphertext_preview + (ciphertext_bytes * 2 > ciphertext_preview.length ? '…' : '')} />
            <WireValue label="GCM authentication tag" format="16 bytes" value={envelope.authentication_tag} />
          </dl>
          <details className="trace-disclosure">
            <summary><Binary size={16} aria-hidden="true" /> Authenticated header <ChevronDown size={16} aria-hidden="true" /></summary>
            <p className="trace-note">AES-GCM binds the protocol label, ratchet fields, root round, and chain index to the ciphertext.</p>
            <dl className="trace-wire-grid">
              <WireValue label="Protocol label" value="pqchat/v1/header" />
              <WireValue label="Ratchet public key fingerprint" format="SHA-256" value={fingerprint(envelope.kem_public_key)} />
              <WireValue label="ML-KEM-768 ratchet public key" format="Base64" value={envelope.kem_public_key} />
              {root_ratchet && <WireValue label="ML-KEM-768 encapsulation" format="Base64" value={envelope.kem_ciphertext} />}
            </dl>
          </details>
        </CardContent>
      </Card>
      <TraceSteps title="How this envelope was encrypted" steps={messageSteps} />
    </>
  );
}

function MessageTrace({ account, chat, seq, onSessionEnd }) {
  const trace = useTrace(account, chat, { through: seq, seq }, onSessionEnd);
  const [recipient, setRecipient] = useState(null);
  const event = trace.data?.events[0];
  if (!event) return <TraceStatus {...trace} />;
  const outgoing = event.sender === account.username;
  const envelope = event.envelopes.find(({ peer }) => peer === recipient) ?? event.envelopes[0];
  return (
    <>
      <div className="trace-message-meta">
        <span><strong>{outgoing ? 'You' : '@' + event.sender}</strong> · <Timestamp value={event.sent} /></span>
        <code title="Message ID">{event.message_id}</code>
      </div>
      {event.envelopes.length > 1 && (
        <div className="trace-recipients" role="group" aria-label="Encrypted copy by recipient">
          {event.envelopes.map(({ peer }) => (
            <Button key={peer} type="button" size="sm" variant={envelope.peer === peer ? 'secondary' : 'outline'}
              aria-pressed={envelope.peer === peer} onClick={() => setRecipient(peer)}>@{peer}</Button>
          ))}
        </div>
      )}
      <MessageEnvelope key={envelope.peer} envelope={envelope} outgoing={outgoing} />
    </>
  );
}

export function MessageEncryption({ account, chat, seq, onSessionEnd }) {
  return (
    <Dialog>
      <DialogTrigger render={<Button type="button" variant="ghost" size="icon-sm" className="inspect-message"
        title="Inspect message encryption" aria-label="Inspect message encryption" />}>
        <LockKeyhole />
      </DialogTrigger>
      <TraceDialog icon={ScanLine} title="Message encryption" description="Inspect the encrypted envelope recorded by the relay.">
        <MessageTrace account={account} chat={chat} seq={seq} onSessionEnd={onSessionEnd} />
      </TraceDialog>
    </Dialog>
  );
}

function TimelineEvent({ event, group, username }) {
  const outgoing = event.sender === username;
  const rotates = event.envelopes.some(({ root_ratchet }) => root_ratchet);
  const label = event.reaction ? 'Encrypted reaction' : !group && event.group_copy ? 'Group message copy' : 'Message';
  return (
    <li className="trace-event" data-root={rotates}>
      <span className="trace-marker">{rotates ? <GitBranch size={15} /> : <LockKeyhole size={14} />}</span>
      <div className="trace-event-content">
        <div className="trace-event-title"><strong>{label} · {outgoing ? 'You' : '@' + event.sender}</strong><Timestamp value={event.sent} /></div>
        <ul className="trace-event-copies">
          {event.envelopes.map((envelope) => (
            <li key={envelope.peer}>
              {group && <strong>{outgoing ? 'To' : 'From'} @{envelope.peer}</strong>}
              <Badge variant={envelope.root_ratchet ? 'default' : 'secondary'}>
                {envelope.root_ratchet ? 'Root rotation + chain step' : 'Chain step'}
              </Badge>
              <span>Round {number.format(envelope.round)} · Index {number.format(envelope.index)} · Pair #{number.format(envelope.pair_seq)}</span>
            </li>
          ))}
        </ul>
      </div>
    </li>
  );
}

function TimelineStart({ start, group }) {
  return (
    <li className="trace-event" data-root="true">
      <span className="trace-marker"><KeyRound size={15} /></span>
      <div className="trace-event-content">
        <div className="trace-event-title">
          <strong>{group ? 'Group created' : 'Authenticated key exchange'}</strong>
          <Timestamp value={start.sent} />
        </div>
        <p className="trace-note">{group ? 'Each pair establishes its encrypted session when needed.'
          : '@' + start.initiator + ' established the initial root and both directional chains at round 0.'}</p>
      </div>
    </li>
  );
}

function Timeline({ account, chat, through, onSessionEnd }) {
  const trace = useTrace(account, chat, { through }, onSessionEnd);
  const { data, pending } = trace;
  return (
    <>
      <TraceSteps title="Signal-Chatting-App protocol" steps={setupSteps} />
      <p className="trace-note">
        {chat.id ? 'Each group recipient has a separate pair session, shared with direct chats and other groups.'
          : 'This pair session also carries group message copies and encrypted reactions.'}{' '}
        Times come from the relay.
      </p>
      {data && (
        <>
          {through > trace.through && (
            <Button type="button" variant="outline" size="sm" className="trace-load" disabled={pending}
              onClick={() => trace.load({ through })}>Show new events</Button>
          )}
          {!data.events.length && <p className="trace-note">No encrypted messages yet.</p>}
          <ol className="trace-events" aria-label="Protocol events, newest first">
            {data.events.map((event) => <TimelineEvent key={event.seq} event={event} group={Boolean(chat.id)} username={account.username} />)}
            {!data.before && <TimelineStart start={data.start} group={Boolean(chat.id)} />}
          </ol>
          {data.before && (
            <Button type="button" variant="outline" size="sm" className="trace-load" disabled={pending || Boolean(trace.error)}
              onClick={() => trace.load({ through: trace.through, before: data.before })}>Load earlier events</Button>
          )}
        </>
      )}
      <TraceStatus {...trace} />
    </>
  );
}

export function RatchetTimeline({ account, chat, through, onSessionEnd }) {
  return (
    <Dialog>
      <DialogTrigger render={<Button type="button" variant="outline" size="sm" className="ratchet-trigger"
        title="Ratchet timeline" aria-label="Ratchet timeline" />}>
        <GitBranch /><span>Ratchets</span>
      </DialogTrigger>
      <TraceDialog icon={GitBranch} title="Ratchet timeline"
        description={chat.id ? chat.name : 'Conversation with @' + chat.peer}>
        <Timeline account={account} chat={chat} through={through} onSessionEnd={onSessionEnd} />
      </TraceDialog>
    </Dialog>
  );
}

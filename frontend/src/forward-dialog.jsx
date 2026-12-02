import React, { useState } from 'react';
import { AlertCircle, Check, Forward } from 'lucide-react';
import { Alert, AlertDescription } from './components/ui/alert';
import { Button } from './components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './components/ui/dialog';
import { Input } from './components/ui/input';
import { ScrollArea } from './components/ui/scroll-area';
import { Spinner } from './components/ui/spinner';
import { Face } from './avatars';
import { forwardMessage } from './client';

const label = (chat) => chat.id ? chat.name : '@' + chat.peer;

export default function ForwardDialog({ account, source, message, chats, onClose, onForwarded, onSessionEnd }) {
  const [query, setQuery] = useState('');
  const [destination, setDestination] = useState(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const matches = chats.filter((chat) => label(chat).toLowerCase().includes(query.trim().toLowerCase()));
  const preview = message.text || message.attachment?.name || message.giphy?.title;

  async function submit(event) {
    event.preventDefault();
    if (!destination || working) return;
    setWorking(true);
    setError('');
    try {
      const result = await forwardMessage(account, source, destination, message);
      onClose();
      onForwarded(destination, result);
    } catch (error) {
      if (error.status === 401) onSessionEnd();
      else setError(error.message);
      setWorking(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !working) onClose(); }}>
      <DialogContent className="directory-dialog">
        <DialogHeader>
          <DialogTitle>Forward message</DialogTitle>
          <DialogDescription>Choose which chat should receive a copy.</DialogDescription>
        </DialogHeader>
        <form className="directory-form" onSubmit={submit}>
          <p className="forward-preview">{preview}</p>
          <Input aria-label="Find a chat" placeholder="Find a chat" value={query} disabled={working}
            onChange={(event) => setQuery(event.target.value)} />
          <ScrollArea className="directory-results">
            {matches.length ? matches.map((chat) => (
              <Button type="button" variant="ghost" className="directory-user" key={chat.peer}
                aria-pressed={destination?.peer === chat.peer} disabled={working} onClick={() => setDestination(chat)}>
                <Face username={chat.peer} groupId={chat.id} version={chat.avatar_version} />
                <span className="activity-name">{label(chat)}</span>
                {destination?.peer === chat.peer && <Check />}
              </Button>
            )) : <p className="directory-note">No chats found</p>}
          </ScrollArea>
          {error && <Alert variant="destructive" role="alert"><AlertCircle /><AlertDescription>{error}</AlertDescription></Alert>}
          <Button type="submit" disabled={!destination || working}>{working ? <Spinner /> : <Forward />} Forward</Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

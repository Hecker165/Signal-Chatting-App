import React, { useRef, useState } from 'react';
import { AlertCircle, Camera, Users } from 'lucide-react';
import { Alert, AlertDescription } from './components/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from './components/ui/avatar';
import { Button } from './components/ui/button';
import { Spinner } from './components/ui/spinner';
import { saveAvatar } from './client';

export function Face({ username, groupId, version, large = false }) {
  const identity = groupId ?? username;
  const tone = [...identity].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % 7;
  const src = groupId ? '/api/groups/' + groupId + '/avatar' : '/api/users/' + encodeURIComponent(username) + '/avatar';

  return (
    <Avatar className={large ? 'face face-large' : 'face'} data-tone={tone} aria-hidden="true">
      {version && <AvatarImage key={version} src={src + '?v=' + version} alt="" />}
      <AvatarFallback>{groupId ? <Users size={large ? 25 : 17} /> : username.slice(0, 2).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

async function prepareAvatar(file) {
  if (file.size > 20 * 1024 ** 2) throw new Error('Choose an image under 20 MB.');
  const url = URL.createObjectURL(file);
  try {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    const { naturalWidth: width, naturalHeight: height } = picture;
    if (!width || !height) throw new Error('This image couldn’t be opened.');
    const side = Math.min(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#fff';
    context.fillRect(0, 0, 256, 256);
    context.drawImage(picture, (width - side) / 2, (height - side) / 2, side, side, 0, 0, 256, 256);
    const encoded = canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
    if (!encoded) throw new Error('This image couldn’t be prepared.');
    return encoded;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function AvatarEditor({ account, groupId, version, onSaved, onSessionEnd }) {
  const input = useRef(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  async function update(file) {
    setWorking(true);
    setError('');
    try {
      const image = file ? await prepareAvatar(file) : null;
      const { avatar_version } = await saveAvatar(account, groupId, image);
      onSaved(avatar_version);
    } catch (error) {
      if (error.status === 401) onSessionEnd();
      else setError(error instanceof DOMException ? 'Choose a JPEG, PNG, or WebP image this browser can open.' : error.message);
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="avatar-editor">
      <Face username={account.username} groupId={groupId} version={version} large />
      <div className="avatar-editor-actions">
        <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden
          onChange={(event) => {
            const file = event.currentTarget.files[0];
            event.currentTarget.value = '';
            if (file) update(file);
          }} />
        <Button type="button" variant="outline" size="sm" disabled={working} onClick={() => input.current.click()}>
          {working ? <Spinner /> : <Camera />} {version ? 'Change photo' : 'Add photo'}
        </Button>
        {version && <Button type="button" variant="ghost" size="sm" disabled={working} onClick={() => update(null)}>Remove</Button>}
      </div>
      {error && <Alert className="avatar-error" variant="destructive" role="alert">
        <AlertCircle /><AlertDescription>{error}</AlertDescription>
      </Alert>}
    </div>
  );
}

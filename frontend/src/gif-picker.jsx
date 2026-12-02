import React, { useEffect, useRef, useState } from 'react';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from './components/ui/popover';
import { ScrollArea } from './components/ui/scroll-area';
import { Spinner } from './components/ui/spinner';
import { ApiError, giphyConfig } from './client';
import { giphyContent, giphyUrl } from './message-content';

function gifChoice(gif) {
  const images = gif.images;
  const url = giphyUrl(images?.fixed_height?.url) ?? giphyUrl(images?.original?.url);
  const content = giphyContent({ id: gif.id, url, title: gif.title });
  if (!content) return null;
  return { content, thumb: giphyUrl(images?.fixed_height_small?.url) ?? content.url };
}

export default function GifPicker({ account, onPick, onSessionEnd }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [result, setResult] = useState(null);
  const sdk = useRef(null);
  const term = query.trim();
  const loading = open && (result?.term !== term || result?.page !== page);

  useEffect(() => {
    if (!open) return;
    let canceled = false;
    const timer = setTimeout(async () => {
      try {
        if (!sdk.current) {
          const [{ GiphyFetch }, { api_key }] = await Promise.all([import('@giphy/js-fetch-api'), giphyConfig(account)]);
          sdk.current = new GiphyFetch(api_key);
        }
        const options = { limit: 18, offset: page * 18, rating: 'pg' };
        const data = term ? await sdk.current.search(term, options) : await sdk.current.trending(options);
        if (canceled) return;
        setResult({
          term, page, gifs: data.data.map(gifChoice).filter(Boolean),
          more: (page + 1) * 18 < Math.min(data.pagination?.total_count ?? 0, 500),
        });
      } catch (error) {
        if (canceled) return;
        if (error instanceof ApiError && error.status === 401) onSessionEnd();
        else setResult({ term, page, gifs: [], error: error instanceof ApiError
          ? error.message : 'GIPHY couldn’t load. Try a different search or reopen the picker.' });
      }
    }, term ? 220 : 0);
    return () => { canceled = true; clearTimeout(timer); };
  }, [account, onSessionEnd, open, page, term]);

  function changeOpen(value) {
    if (!value) {
      setQuery('');
      setPage(0);
      setResult(null);
    }
    setOpen(value);
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger render={<Button type="button" size="icon-lg" variant="ghost" className="gif-trigger" aria-label="Choose a GIF" title="Choose a GIF" />}>
        GIF
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="gif-picker">
        <PopoverTitle className="sr-only">Choose a GIF</PopoverTitle>
        <Input aria-label="Search GIPHY" placeholder="Search GIPHY" value={query} maxLength={80}
          onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
        {loading ? <div className="gif-picker-status" role="status"><Spinner /> Loading GIFs…</div>
          : result?.error ? <p className="gif-picker-status" role="alert">{result.error}</p>
          : result?.gifs.length ? (
            <ScrollArea key={term + ':' + page} className="gif-results">
              <div className="gif-grid">
                {result.gifs.map(({ content, thumb }) => (
                  <Button type="button" variant="ghost" key={content.id} className="gif-choice" aria-label={'Choose ' + content.title}
                    onClick={() => { onPick(content); changeOpen(false); }}>
                    <img src={thumb} alt="" loading="lazy" referrerPolicy="no-referrer" />
                  </Button>
                ))}
              </div>
            </ScrollArea>
          ) : <p className="gif-picker-status">No GIFs found</p>}
        <div className="gif-picker-footer">
          <a href="https://giphy.com/" target="_blank" rel="noopener noreferrer">Powered by GIPHY</a>
          <div>
            {page > 0 && <Button type="button" variant="ghost" size="xs" disabled={loading} onClick={() => setPage(page - 1)}>Previous</Button>}
            {result?.more && <Button type="button" variant="ghost" size="xs" disabled={loading} onClick={() => setPage(page + 1)}>Next</Button>}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

'use client';

import { useState } from 'react';

export type FailedEmail = {
  id: string;
  from_email: string;
  subject: string | null;
  error: string | null;
  received_at: string;
  gmail_id: string | null;
};

const dateLabel = new Intl.DateTimeFormat('en-HK', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Hong_Kong'
});

export function FailedEmailList({ items, loadError, onRefresh }: {
  items: FailedEmail[];
  loadError: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [source, setSource] = useState<{ id: string; body: string } | null>(null);

  async function act(id: string, retry: boolean) {
    setBusy(id);
    setNotice('');
    try {
      const response = await fetch(`/api/inbound/failed/${id}`, { method: retry ? 'POST' : 'GET' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not load this email.');
      if (retry) {
        setSource(null);
        await onRefresh();
        setNotice(result.completed ? 'Email processed.' : 'This email still needs attention. See the reason below.');
      } else {
        setSource({ id, body: result.body || '(No message body)' });
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not complete this action.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="divide-y divide-edge">
      {notice && <p className="px-6 py-3 text-sm" role="status">{notice}</p>}
      {loadError && <p className="px-6 py-3 text-sm" role="alert">Could not load failed emails. <button type="button" className="underline" onClick={onRefresh}>Refresh</button></p>}
      {!items.length && !loadError && <p className="px-6 py-6 text-sm text-text-mute">No failed emails.</p>}
      {items.map(item => (
        <article key={item.id} className="px-6 py-4 space-y-2">
          <h3 className="font-semibold break-words">{item.subject || '(No subject)'}</h3>
          <p className="text-xs text-text-mute break-words">{item.from_email} · {dateLabel.format(new Date(item.received_at))} HKT</p>
          <p className="text-sm break-words">{item.error || 'Processing failed.'}</p>
          {item.gmail_id && (
            <div className="flex gap-4 text-sm">
              <button type="button" className="underline disabled:opacity-50" disabled={!!busy}
                onClick={() => source?.id === item.id ? setSource(null) : void act(item.id, false)}>
                {source?.id === item.id ? 'Hide source' : 'View source email'}
              </button>
              <button type="button" className="font-semibold underline disabled:opacity-50" disabled={!!busy}
                onClick={() => void act(item.id, true)}>Retry</button>
              {busy === item.id && <span role="status" className="text-text-mute">Working…</span>}
            </div>
          )}
          {source?.id === item.id && (
            <div className="whitespace-pre-wrap break-words max-h-72 overflow-auto rounded bg-surface-muted p-3 text-xs">{source.body}</div>
          )}
        </article>
      ))}
    </div>
  );
}

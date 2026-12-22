'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { Post, PostStatus, PostWithPeople, STATUS_LABEL, STATUS_ORDER, CATEGORIES, CATEGORY_LABEL, CATEGORY_GLYPH, PLATFORMS, PLATFORM_GLYPH, formatPublishTime, normalizeCategories, normalizePlatforms, postCategories, normalizeQuotaCount } from '@/lib/types';
import { getBrowserClient } from '@/lib/supabase/client';
import { X, Trash2, Sparkles, Mail, Briefcase, Building2, FileText, Check, Loader2, Pen, Type, RotateCcw } from 'lucide-react';
import { Tape } from './ui/Tape';
import { NameInput } from './ui/NameInput';
import { useIsMobile } from '@/lib/useIsMobile';
import { normalizeMentionedPeople } from '@/lib/emailParticipants';
import { DESIGNERS, INTERNAL_PICS, normalizeDesigner, normalizeInternalPic } from '@/lib/assignmentOptions';

import { hongKongDateKey } from '@/lib/calendarDate';

const ALL_STATUSES: PostStatus[] = STATUS_ORDER;

const PUBLISH_TIME_24H = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function formatPublishTimeEntry(raw: string) {
  const cleaned = raw.replace(/[^\d:]/g, '').slice(0, 5);
  if (cleaned.includes(':')) {
    const [rawHour = '', rawMinute = ''] = cleaned.split(':');
    const hour = rawHour.slice(0, 2);
    const minute = rawMinute.slice(0, 2);
    return `${hour.length === 1 ? `0${hour}` : hour}:${minute}`;
  }
  const digits = cleaned.replace(/\D/g, '').slice(0, 4);
  return digits.length > 2 ? `${digits.slice(0, 2)}:${digits.slice(2)}` : digits;
}

export type RecentNames = {
  designer: string[];
  copy_writer: string[];
  internal_pic: string[];
  client_pic: string[];
};

export function PostModal({
  post, initialDate, recentNames, canEdit = true, onClose, onSaved
}: {
  post: PostWithPeople | null;
  initialDate?: string;
  recentNames: RecentNames;
  canEdit?: boolean;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const supabase = getBrowserClient();
  const [title, setTitle] = useState(post?.title ?? '');
  const [platform, setPlatform] = useState<string[]>(normalizePlatforms(post?.platform, ['IG']));
  const [category, setCategory] = useState<string[]>(postCategories(post));
  const stagingPost = post?.status === 'staging' && !post?.publish_date;
  const [publishDate, setPublishDate] = useState<string>(
    post?.publish_date
      ?? initialDate
      ?? (post ? '' : hongKongDateKey())
  );
  const [publishTime, setPublishTime] = useState(formatPublishTime(post?.publish_time));
  const publishTimeValid = !publishTime || PUBLISH_TIME_24H.test(publishTime);
  const [quotaEnabled, setQuotaEnabled] = useState(post?.quota_enabled ?? true);
  const [quotaCount, setQuotaCount] = useState<string>(String(normalizeQuotaCount(post?.quota_count)));
  const [targetLaunchDate, setTargetLaunchDate] = useState<string>(post?.target_launch_date ?? '');
  const [requestDate, setRequestDate] = useState<string>(post?.request_date ?? '');
  const [status, setStatus] = useState<PostStatus>(post?.status ?? 'in_progress');
  const [designer, setDesigner] = useState<string>(normalizeDesigner(post?.designer));
  const [copyWriter, setCopyWriter] = useState<string>(post?.copy_writer ?? '');
  const [internalPic, setInternalPic] = useState<string>(normalizeInternalPic(post?.internal_pic));
  const [clientPic, setClientPic] = useState<string>(post?.client_pic ?? '');
  const [notes, setNotes] = useState(post?.notes ?? '');
  const [copyDraft, setCopyDraft] = useState(post?.copy_draft ?? '');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [generatedDraft, setGeneratedDraft] = useState<{
    draft: string; warnings: string[]; emailUsed: boolean; librarySize: number;
    references: { id: string; title: string; url: string | null }[];
  } | null>(null);
  const draftAbort = useRef<AbortController | null>(null);
  useEffect(() => () => draftAbort.current?.abort(), []);
  const [savedFlash, setSavedFlash] = useState(false);
  const savedPostId = useRef(post?.id);
  const savedVersion = useRef(post?.updated_at);
  const saveLock = useRef(false);
  const firstFieldRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTimeout(() => firstFieldRef.current?.focus(), 100);
  }, []);

  const fields = { title, platform, category, publishDate, publishTime, quotaEnabled, quotaCount,
    targetLaunchDate, requestDate, status, designer, copyWriter, internalPic, clientPic, notes, copyDraft };
  const baseline = useRef(fields);
  type Fields = typeof fields;
  type Recovery = { version?: string; changes: Partial<Fields> };
  const changes: Partial<Fields> = Object.fromEntries(
    (Object.keys(fields) as (keyof Fields)[]).filter(key =>
      JSON.stringify(fields[key]) !== JSON.stringify(baseline.current[key])
    ).map(key => [key, fields[key]])
  );
  const dirty = Object.keys(changes).length > 0;
  const storageKey = 'sony-post-draft:' + (post?.id ?? 'new');
  const [recovery, setRecovery] = useState<Recovery | null>(null);

  useEffect(() => {
    if (!canEdit) return;
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved) setRecovery(JSON.parse(saved));
    } catch { /* Storage may be unavailable. */ }
  }, [canEdit, storageKey]);

  const clearRecovery = useCallback(() => {
    try { sessionStorage.removeItem(storageKey); } catch { /* Storage may be unavailable. */ }
    setRecovery(null);
  }, [storageKey]);

  const wroteRecovery = useRef(false);
  const serializedRecovery = JSON.stringify({ version: savedVersion.current, changes });
  useEffect(() => {
    if (!canEdit) return;
    try {
      if (dirty) {
        sessionStorage.setItem(storageKey, serializedRecovery);
        wroteRecovery.current = true;
      } else if (wroteRecovery.current) {
        sessionStorage.removeItem(storageKey);
        wroteRecovery.current = false;
      }
    } catch { /* Storage may be unavailable. */ }
  }, [canEdit, dirty, serializedRecovery, storageKey]);

  useEffect(() => {
    if (!canEdit || !dirty) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [canEdit, dirty]);

  function restoreDraft() {
    if (!recovery) return;
    const restored = { ...fields, ...recovery.changes };
    setTitle(restored.title);
    setPlatform(restored.platform);
    setCategory(restored.category);
    setPublishDate(restored.publishDate);
    setPublishTime(restored.publishTime);
    setQuotaEnabled(restored.quotaEnabled);
    setQuotaCount(restored.quotaCount);
    setTargetLaunchDate(restored.targetLaunchDate);
    setRequestDate(restored.requestDate);
    setStatus(restored.status);
    setDesigner(restored.designer);
    setCopyWriter(restored.copyWriter);
    setInternalPic(restored.internalPic);
    setClientPic(restored.clientPic);
    setNotes(restored.notes);
    setCopyDraft(restored.copyDraft);
    setRecovery(null);
  }

  const requestClose = useCallback(() => {
    if (saveLock.current || deleting || drafting) return;
    if (canEdit && dirty) {
      let recoverable = false;
      try {
        sessionStorage.setItem(storageKey, serializedRecovery);
        recoverable = true;
      } catch { /* Allow the user to keep editing when recovery cannot be saved. */ }
      if (!window.confirm(recoverable
        ? 'Close and keep your unsaved changes as a draft in this tab?'
        : 'Draft recovery is unavailable. Close and discard your unsaved changes?')) return;
    }
    onClose();
  }, [canEdit, deleting, dirty, drafting, onClose, serializedRecovery, storageKey]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        requestClose();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestClose]);

  async function save(draftOverride?: string, keepOpen = false) {
    if (!canEdit || saveLock.current || deleting || !publishTimeValid) return;
    saveLock.current = true;
    setSaving(true);
    setDraftError(null);
    try {
      const { data: sess } = await supabase.auth.getSession();
      if (!sess.session) {
        setSaving(false);
        alert('You need to sign in to save changes.');
        return;
      }
      const trim = (s: string) => s.trim() || null;
      let effectiveStatus = status;
      if (post?.status === 'staging' && publishDate) {
        effectiveStatus = 'in_progress';
      } else if (post?.status === 'in_progress' && !publishDate) {
        effectiveStatus = 'staging';
      } else if (post?.status === 'staging' && !publishDate) {
        effectiveStatus = 'staging';
      }
      const normalizedCategory = normalizeCategories(category);
      const normalizedQuotaCount = normalizeQuotaCount(quotaCount);
      const payload: Partial<Post> = {
        title: title || '(untitled)',
        platform: normalizePlatforms(platform, ['IG']),
        category: normalizedCategory.length > 0 ? normalizedCategory : null,
        publish_date: publishDate || null,
        publish_time: publishTime || null,
        quota_month: null,
        quota_enabled: quotaEnabled,
        quota_count: normalizedQuotaCount,
        target_launch_date: targetLaunchDate || null,
        request_date: requestDate || null,
        status: effectiveStatus,
        designer: trim(designer),
        copy_writer: trim(copyWriter),
        internal_pic: trim(internalPic),
        client_pic: trim(clientPic),
        notes,
        copy_draft: draftOverride ?? copyDraft
      };
      if (savedPostId.current) {
        const update = supabase.from('posts').update(payload).eq('id', savedPostId.current);
        const { data, error } = await (savedVersion.current
          ? update.eq('updated_at', savedVersion.current)
          : update.is('updated_at', null)).select('updated_at').maybeSingle();
        if (error) throw error;
        if (!data) {
          setDraftError('This post changed or was removed while you were editing. Close and reopen it to review the latest version and recover your edits.');
          return;
        }
        savedVersion.current = data.updated_at;
      } else {
        const { data: client, error: clientError } = await supabase.from('clients').select('id').eq('slug', 'sony').single();
        if (clientError || !client) throw clientError || new Error('Sony client not found.');
        const { data: created, error } = await supabase.from('posts').insert({ ...payload, client_id: client.id, source: 'manual' }).select('id, updated_at').single();
        if (error) throw error;
        savedPostId.current = created.id;
        savedVersion.current = created.updated_at;
      }
      if (draftOverride !== undefined) {
        setCopyDraft(draftOverride);
        if (!keepOpen) setGeneratedDraft(null);
      }
      baseline.current = { ...fields, status: effectiveStatus, copyDraft: draftOverride ?? copyDraft };
      setStatus(effectiveStatus);
      clearRecovery();
      setSavedFlash(true);
      if (!keepOpen) await onSaved();
    } catch {
      setDraftError('Could not save. Your draft is still here; please retry.');
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  }

  const latestSave = useRef(save);
  latestSave.current = save;

  async function remove() {
    if (!canEdit || !post?.id) return;
    setDeleting(true);
    const { data: sess } = await supabase.auth.getSession();
    if (!sess.session) {
      setDeleting(false);
      alert('You need to sign in to delete posts.');
      return;
    }
    if (!confirm('Delete this post?')) {
      setDeleting(false);
      return;
    }

    const { error: unlinkError } = await supabase
      .from('email_ingests')
      .update({ created_post_id: null })
      .eq('created_post_id', post.id);
    if (unlinkError) {
      setDeleting(false);
      alert(`Could not prepare delete: ${unlinkError.message}`);
      return;
    }

    const { error: deleteError } = await supabase
      .from('posts')
      .delete()
      .eq('id', post.id);
    if (deleteError) {
      setDeleting(false);
      alert(`Could not delete post: ${deleteError.message}`);
      return;
    }

    setDeleting(false);
    clearRecovery();
    await onSaved();
  }

  async function runDraft() {
    if (!canEdit || drafting) return;
    const controller = new AbortController();
    draftAbort.current = controller;
    setDrafting(true);
    setDraftError(null);
    const timeout = setTimeout(() => controller.abort(), 120_000);
    try {
      const res = await fetch('/api/ai/draft', {
        method: 'POST', signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, platform, notes, category, postId: savedPostId.current, publishDate: publishDate || null })
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'Could not generate a draft. Please retry.');
      if (typeof result.draft !== 'string' || !result.draft.trim()) throw new Error('AI returned an empty draft. Please retry.');
      clearTimeout(timeout);
      setGeneratedDraft(result);
      setCopyDraft(result.draft);
      setSavedFlash(false);
      await latestSave.current(result.draft, true);
    } catch (error) {
      setDraftError(error instanceof Error && error.name === 'AbortError'
        ? 'Drafting timed out. Please retry; your existing copy has not changed.'
        : error instanceof Error ? error.message : 'Could not generate a draft. Please retry.');
    } finally {
      clearTimeout(timeout);
      setDrafting(false);
    }
  }

  const showEmail = canEdit && post?.source === 'email' && post?.source_meta;
  const normalizedMentions = normalizeMentionedPeople(
    {
      mentioned_internal: post?.source_meta?.mentioned_internal,
      mentioned_client: post?.source_meta?.mentioned_client
    },
    post?.source_meta?.effective_from || post?.source_meta?.from
  );
  const isMobile = useIsMobile();

  return (
    <div className="fixed inset-0 z-50 bg-black/40 dark:bg-black/60 flex items-center justify-center p-0 sm:p-4 backdrop-blur-sm" onClick={requestClose}>
      <div
        onClick={e => e.stopPropagation()}
        className={`sheet bg-surface text-ink w-full max-w-3xl max-h-[90vh] overflow-hidden flex flex-col border border-edge-strong shadow-pop ${
          isMobile ? 'h-screen max-h-screen rounded-none' : 'rounded-xl border'
        }`}>
        {/* ─── Header ─── */}
        <div className="px-4 sm:px-6 py-4 border-b border-edge flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[10px] uppercase tracking-[0.16em] text-text-mute font-mono font-semibold">
              {post ? (canEdit ? 'Edit' : 'View') : 'New'} post
              {showEmail && (
                <span className="ml-1 inline-flex items-center gap-1 text-magenta">
                  <Mail size={10} /> from email
                </span>
              )}
            </div>
            <h2 className="font-display text-[22px] tracking-tight font-medium mt-1 truncate text-ink">
              {title || <span className="text-text-faint italic">Untitled post</span>}
            </h2>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Tape status={status} size="md" />
            <button
              onClick={requestClose}
              aria-label="Close"
              className="p-1.5 -mr-1 text-text-mute hover:text-ink hover:bg-surface-muted rounded-md transition">
              <X size={18} />
            </button>
          </div>
        </div>

        {canEdit && recovery && !dirty && (
          <div className="px-6 py-3 flex flex-wrap items-center gap-3 text-sm border-b border-edge" role="status">
            <span className="flex-1">{recovery.version !== savedVersion.current
              ? 'This draft was based on an older version. Review the restored fields before saving.'
              : 'You have unsaved changes from your last edit.'}</span>
            <button type="button" className="underline" onClick={restoreDraft}>Restore draft</button>
            <button type="button" className="underline" onClick={clearRecovery}>Discard</button>
          </div>
        )}
        {/* ─── Body ─── */}
        <div className={`flex-1 overflow-y-auto ${showEmail ? 'grid md:grid-cols-[1.4fr_1fr]' : ''}`}>
          {/* FORM */}
          <fieldset disabled={saving || deleting} className="min-w-0 p-4 sm:p-6 space-y-5">
              {canEdit && post?.status === 'staging' && (
              <div className="px-3 py-2.5 rounded-md border border-plum/30 bg-plum/5 text-sm flex items-start gap-2.5">
                <span className="font-mono text-[10px] uppercase tracking-[0.12em] px-2 py-0.5 rounded-full bg-plum text-white shrink-0 mt-0.5">
                  Staging
                </span>
                <div className="flex-1">
                  <div className="text-ink">
                    <span className="font-medium">This post needs a launch date.</span>{' '}
                    <span className="text-text-mute">
                      Fill in the <span className="font-mono text-[11px]">Publish date</span> field below
                      and save — the status will move to in_progress and the post will appear on the calendar.
                    </span>
                  </div>
                  {post.source_meta?.routed_reason && (
                    <div className="mt-1 text-[11px] text-text-mute font-mono">
                      {post.source_meta.routed_reason}
                    </div>
                  )}
                </div>
              </div>
            )}
            <Field label="Title">
              <input
                ref={firstFieldRef}
                value={title}
                onChange={e => setTitle(e.target.value)}
                readOnly={!canEdit}
                placeholder="Friday IG post for Sony Alpha 7C II"
                className={inputCls} />
            </Field>

            <div className="grid grid-cols-2 gap-4">
              <Field label="Platforms">
                <div className="flex flex-wrap gap-1.5">
                  {PLATFORMS.map(p => {
                    const active = platform.includes(p);
                    const isLogo = p === 'IG' || p === 'FB';
                    return (
                      <button
                        key={p}
                        type="button"
                        disabled={!canEdit}
                        onClick={() => setPlatform(active ? platform.filter(x => x !== p) : [...platform, p])}
                        title={p}
                        className={`px-1.5 py-1 rounded-md border transition flex items-center gap-1.5 ${
                          active
                            ? 'bg-btn border-btn text-white shadow-soft'
                            : 'bg-surface border-edge hover:border-edge-strong text-text-soft'
                        } ${!canEdit ? 'opacity-70 cursor-default' : ''}`}>
                        {isLogo ? (
                          <img
                            src={p === 'IG' ? '/platforms/instagram.png' : '/platforms/facebook.png'}
                            alt={p}
                            width={20}
                            height={20}
                            className="block shrink-0 rounded"
                            style={{ width: 20, height: 20 }}
                          />
                        ) : (
                          <span className={`text-[11px] font-semibold uppercase tracking-wide ${active ? 'text-white' : 'text-text-soft'}`}>
                            {PLATFORM_GLYPH[p]}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </Field>
              <Field label="Categories">
                <div className="flex flex-wrap gap-1">
                  {CATEGORIES.map(c => {
                    const active = category.includes(c);
                    return (
                      <button
                        key={c}
                        type="button"
                        disabled={!canEdit}
                        onClick={() => setCategory(active ? category.filter(x => x !== c) : [...category, c])}
                        title={CATEGORY_LABEL[c]}
                        className={`min-w-[32px] px-1.5 py-1 rounded-md border transition flex items-center justify-center ${
                          active
                            ? 'bg-btn border-btn text-white shadow-soft'
                            : 'bg-surface border-edge hover:border-edge-strong text-text-soft'
                        } ${!canEdit ? 'opacity-70 cursor-default' : ''}`}>
                        <span className="text-[11px] font-semibold uppercase tracking-wide">
                          {CATEGORY_GLYPH[c]}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {category.length > 0 && (
                  <div className="mt-1.5 text-[10px] uppercase tracking-[0.14em] text-text-mute font-mono">
                    {category.map(c => (CATEGORY_LABEL as Record<string, string>)[c] || c).join(' · ')}
                  </div>
                )}
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Field label="Publish date" required={stagingPost}>
                  <input
                    type="date"
                    value={publishDate}
                    onChange={e => setPublishDate(e.target.value)}
                    readOnly={!canEdit}
                    disabled={!canEdit}
                    className={`${inputCls} ${stagingPost && !publishDate ? 'border-plum ring-2 ring-plum/30 bg-plum/5' : ''}`}
                  />
                </Field>
                <Field label="Publish time">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="HH:mm"
                      maxLength={5}
                      pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9]"
                      value={publishTime}
                      onChange={e => setPublishTime(formatPublishTimeEntry(e.target.value))}
                      readOnly={!canEdit}
                      disabled={!canEdit}
                      aria-invalid={!publishTimeValid}
                      className={`${inputCls} ${!publishTimeValid ? 'border-red-500' : ''}`}
                    />
                    <button
                      type="button"
                      onClick={e => {
                        e.preventDefault();
                        e.stopPropagation();
                        setPublishTime('');
                      }}
                      disabled={!canEdit || !publishTime}
                      aria-label="Reset publish time"
                      title="Reset publish time"
                      className="shrink-0 p-1.5 rounded-md text-text-mute hover:text-ink hover:bg-surface-muted transition disabled:opacity-25 disabled:cursor-not-allowed">
                      <RotateCcw size={14} />
                    </button>
                  </div>
                  <div className="mt-1 text-[10px] font-mono text-text-faint">
                    24-hour HH:mm · Optional — leave blank until the post is ready to schedule.
                  </div>
                  {!publishTimeValid && (
                    <div className="mt-1 text-[10px] text-red-600">Enter a valid 24-hour time from 00:00 to 23:59.</div>
                  )}
                </Field>
                <Field label="Quota month">
                  <div className="text-[12px] text-text-soft">
                    {publishDate ? publishDate.slice(0, 7) : 'No publish date set'}
                  </div>
                  <label className={`mt-2 flex items-center gap-2 text-[11px] text-text-soft ${!canEdit ? 'opacity-70' : ''}`}>
                    <input
                      type="checkbox"
                      checked={quotaEnabled}
                      onChange={e => setQuotaEnabled(e.target.checked)}
                      disabled={!canEdit}
                      className="h-3.5 w-3.5 accent-btn"
                    />
                    Include in monthly quota
                  </label>
                  <div className="mt-1 text-[10px] font-mono text-text-faint">
                    {quotaEnabled
                      ? 'Counts in the publish month automatically. Undated posts do not count.'
                      : 'Off — this separate job will not count in any quota month.'}
                  </div>
                </Field>
                <Field label="Quota count">
                  <input
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={quotaCount}
                    onChange={e => setQuotaCount(e.target.value)}
                    readOnly={!canEdit}
                    disabled={!canEdit}
                    className={inputCls}
                  />
                  <div className="mt-1 text-[10px] font-mono text-text-faint">
                    Counts as this many quota slots. Defaults to 1.
                  </div>
                </Field>
              </div>
              {(targetLaunchDate || (canEdit && requestDate) || post?.target_launch_date || (canEdit && post?.request_date)) && (
                <div className={`grid gap-3 -mt-2 ${canEdit ? 'grid-cols-2' : 'grid-cols-1'}`}>
                  <Field label={
                    <span className="flex items-center gap-1.5">
                      <span className="text-[10px] text-text-mute font-mono">Target Launch</span>
                      <span className="text-[9px] text-text-faint">from email</span>
                    </span>
                  }>
                    <input type="date" value={targetLaunchDate} onChange={e => setTargetLaunchDate(e.target.value)} readOnly={!canEdit} disabled={!canEdit} className={inputCls} />
                  </Field>
                  {canEdit && (
                    <Field label={
                      <span className="flex items-center gap-1.5">
                        <span className="text-[10px] text-text-mute font-mono">Request Date</span>
                        <span className="text-[9px] text-text-faint">copy deadline</span>
                      </span>
                    }>
                      <input type="date" value={requestDate} onChange={e => setRequestDate(e.target.value)} readOnly={!canEdit} disabled={!canEdit} className={inputCls} />
                    </Field>
                  )}
                </div>
              )}
            </div>

            <Field label="Status">
              <div className="flex flex-wrap gap-1.5">
                {ALL_STATUSES.map(s => {
                  const active = status === s;
                  return (
                    <button
                      key={s}
                      type="button"
                      disabled={!canEdit}
                      onClick={() => setStatus(s)}
                      className={`text-[11px] px-3 py-1.5 rounded-md border font-medium transition ${
                        active
                          ? 'bg-btn text-btn-text border-ink shadow-soft'
                          : 'bg-surface text-text-soft border-edge hover:border-edge-strong'
                      } ${!canEdit ? 'opacity-70 cursor-default' : ''}`}>
                      {STATUS_LABEL[s]}
                    </button>
                  );
                })}
              </div>
            </Field>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {canEdit && (
                <Field label={<><Pen size={11} className="inline mr-1" />Designer</>}>
                  <select
                    id="designer"
                    value={designer}
                    onChange={e => setDesigner(e.target.value)}
                    className={inputCls}>
                    <option value="">Select designer</option>
                    {DESIGNERS.map(name => <option key={name} value={name}>{name}</option>)}
                  </select>
                </Field>
              )}
              {canEdit && (
                <Field label={<><Type size={11} className="inline mr-1" />Copy writer</>}>
                  <NameInput
                    id="copy-writer"
                    value={copyWriter}
                    onChange={setCopyWriter}
                    suggestions={recentNames.copy_writer}
                    placeholder="e.g. Cheri Cheung"
                    className={inputCls} />
                </Field>
              )}
              <Field label={<><Briefcase size={11} className="inline mr-1" />Internal PIC</>}>
                <select
                  id="internal-pic"
                  value={internalPic}
                  onChange={e => setInternalPic(e.target.value)}
                  disabled={!canEdit}
                  className={inputCls}>
                  <option value="">Select internal PIC</option>
                  {INTERNAL_PICS.map(name => <option key={name} value={name}>{name}</option>)}
                </select>
              </Field>
              <Field label={<><Building2 size={11} className="inline mr-1" />Client PIC</>}>
                <NameInput
                  id="client-pic"
                  value={clientPic}
                  onChange={canEdit ? setClientPic : () => {}}
                  suggestions={recentNames.client_pic}
                  readOnly={!canEdit}
                  disabled={!canEdit}
                  placeholder="e.g. Sony HK"
                  className={inputCls} />
              </Field>
            </div>

            <Field label={<><FileText size={11} className="inline mr-1" />Notes</>}>
              <textarea value={notes ?? ''} onChange={e => setNotes(e.target.value)} readOnly={!canEdit} rows={3}
                placeholder="Context, talking points, links…"
                className={inputCls} />
            </Field>

            {canEdit && (
              <Field
                label={
                  <div className="flex items-center justify-between w-full">
                    <span><Sparkles size={11} className="inline mr-1" />Copy draft</span>
                    <button
                      aria-label="AI draft"
                      type="button"
                      onClick={runDraft}
                      disabled={drafting || saving || deleting || !title || !publishTimeValid}
                      className="text-[10px] uppercase tracking-[0.14em] font-mono flex items-center gap-1.5 text-accent-deep hover:text-ink disabled:text-text-faint font-semibold">
                      {drafting ? <><Loader2 size={11} className="animate-spin" /> drafting</> : <><Sparkles size={11} /> AI draft</>}
                    </button>
                  </div>
                }>
                <textarea
                  value={copyDraft ?? ''}
                  onChange={e => setCopyDraft(e.target.value)}
                  rows={5}
                  className={inputCls}
                  placeholder="AI-drafted or hand-written copy…" />
                <p className="text-[11px] text-text-mute mt-1">AI drafts save automatically when generated, using Sony HK references, your notes and the linked email when available.</p>
                {draftError && <p role="alert" className="mt-2 text-xs text-red-600">{draftError}</p>}
                {generatedDraft && (
                  <div className="mt-3 rounded-xl border border-edge bg-surface-muted p-3 space-y-3">
                    <div className="text-xs font-semibold">{savedFlash ? 'AI draft saved automatically' : 'AI draft — not saved yet'}</div>
                    {generatedDraft.warnings.length > 0 && (
                      <div className="text-xs space-y-1" role="status">
                        <div className="font-semibold">Details to check</div>
                        <ul className="list-disc pl-4 space-y-1">{generatedDraft.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>
                      </div>
                    )}
                    <details className="text-[11px] text-text-mute">
                      <summary className="cursor-pointer">{generatedDraft.references.length} examples from {generatedDraft.librarySize} Sony posts · {generatedDraft.emailUsed ? 'Linked email included' : 'Title and notes'}</summary>
                      <ul className="mt-2 space-y-1">{generatedDraft.references.map(reference => (
                        <li key={reference.id}>{reference.url
                          ? <a href={reference.url} target="_blank" rel="noopener noreferrer" className="underline">{reference.title}</a>
                          : reference.title}</li>
                      ))}</ul>
                    </details>
                  </div>
                )}
              </Field>
            )}
          </fieldset>

          {/* EMAIL PEEK */}
          {showEmail && (
            <div className="bg-surface-muted border-l border-edge p-4 sm:p-6 space-y-4">
              <div>
                <div className="text-[10px] uppercase tracking-[0.16em] text-text-mute font-mono font-semibold mb-1.5">From email</div>
                <div className="font-display text-lg tracking-tight leading-tight font-medium text-ink">
                  {post.source_meta.subject || '(no subject)'}
                </div>
              </div>
              {post.source_meta.from && (
                <div className="text-xs text-text-soft font-mono">
                  <span className="text-text-mute">From:</span> {post.source_meta.from}
                </div>
              )}
              {post.source_meta.confidence != null && (
                <div className="inline-flex items-center gap-2 text-[10px] font-mono uppercase tracking-wide bg-accent text-ink px-2.5 py-1 rounded-full font-semibold">
                  AI {(post.source_meta.confidence * 100).toFixed(0)}% confident
                </div>
              )}
              {post.source_meta.parse_warnings?.length > 0 && (
                <div>
                  <div className="text-[10px] uppercase tracking-[0.16em] text-text-mute font-mono font-semibold mb-1.5">
                    ⚠ AI flagged these issues
                  </div>
                  <ul className="text-xs text-text-soft leading-relaxed space-y-1 list-disc pl-5">
                    {post.source_meta.parse_warnings.map((w: string, i: number) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
              {normalizedMentions.mentioned_internal.length > 0 && (
                <div>
                  <div className="text-[10px] uppercase tracking-[0.16em] text-text-mute font-mono font-semibold mb-1.5">Mentioned internal</div>
                  <div className="flex flex-wrap gap-1">
                    {normalizedMentions.mentioned_internal.map((n: string, i: number) => (
                      <span key={i} className="tag-internal text-xs px-2 py-0.5 rounded-full font-mono">{n}</span>
                    ))}
                  </div>
                </div>
              )}
              {normalizedMentions.mentioned_client.length > 0 && (
                <div>
                  <div className="text-[10px] uppercase tracking-[0.16em] text-text-mute font-mono font-semibold mb-1.5">Mentioned client</div>
                  <div className="flex flex-wrap gap-1">
                    {normalizedMentions.mentioned_client.map((n: string, i: number) => (
                      <span key={i} className="tag-client text-xs px-2 py-0.5 rounded-full font-mono">{n}</span>
                    ))}
                  </div>
                </div>
              )}
              <div className="pt-3 border-t border-edge">
                <div className="text-[10px] uppercase tracking-[0.16em] text-text-mute font-mono font-semibold mb-2">Original body</div>
                <div className="text-xs text-text-soft leading-relaxed font-mono whitespace-pre-wrap max-h-72 overflow-y-auto">
                  {post.source_meta.body || post.notes || '(no body)'}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ─── Footer ─── */}
        <div className="px-6 py-3.5 border-t border-edge flex items-center justify-between bg-surface-muted">
          {canEdit && post?.id ? (
            <button
              type="button"
              onClick={remove}
              disabled={deleting || saving || drafting}
              className="text-magenta hover:text-ink text-[11px] uppercase tracking-[0.14em] font-mono font-semibold flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-surface transition disabled:opacity-40 disabled:cursor-not-allowed">
              {deleting ? <><Loader2 size={12} className="animate-spin" /> deleting</> : <><Trash2 size={12} /> Delete</>}
            </button>
          ) : <span />}
          <div className="flex items-center gap-2">
            <button onClick={requestClose} className="px-4 py-1.5 text-[12px] font-medium text-text-soft hover:text-ink hover:bg-surface rounded-md transition">
              {canEdit && !savedFlash ? 'Cancel' : 'Close'}
            </button>
            {canEdit && (
              <button
                onClick={() => save()}
                disabled={saving || drafting || !title || !publishTimeValid}
                className="px-5 py-1.5 text-[12px] font-semibold bg-btn text-btn-text rounded-md hover:bg-accent hover:text-ink transition flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed shadow-soft">
                {saving ? <><Loader2 size={12} className="animate-spin" /> saving</>
                  : savedFlash ? <><Check size={12} /> saved</>
                  : <>Save</>}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const inputCls = 'w-full bg-transparent border-b border-edge focus:border-ink focus:outline-none px-0 py-1.5 text-sm transition placeholder:text-text-faint text-ink';

function Field({ label, children, required }: { label: React.ReactNode; children: React.ReactNode; required?: boolean }) {
  return (
    <label className="block">
      <div className="text-[10px] uppercase tracking-[0.16em] text-text-mute font-mono font-semibold mb-1.5">
        {label}
        {required && <span className="text-plum ml-1" title="Required for staging posts">*</span>}
      </div>
      {children}
    </label>
  );
}

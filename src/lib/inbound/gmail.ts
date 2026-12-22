// Gmail API poller — uses a service account with domain-wide delegation
// to read agent@naughtythings.com.hk's inbox every minute.
//
// We never store messages. The mailbox is the source of truth.
// We track a "last seen" historyId in app_state; Gmail's historyId is
// monotonically increasing per mailbox, so re-polling is safe and we
// never miss or double-ingest a message.

import { google, gmail_v1 } from 'googleapis';
import { JWT } from 'google-auth-library';
import { createAdminClient } from '@/lib/supabase/server';
import { ParseResultSchema } from '@/lib/ai/parseEmailSchema';
import { parseEmail } from '@/lib/ai/parseEmail';
import { htmlTablesToMarkdown } from '@/lib/ai/htmlTable';
import { planningDateRows } from '@/lib/ai/tableDates';
import { normalizeCategories, normalizePlatforms } from '@/lib/types';
import { inferEffectiveFrom, normalizeMentionedPeople } from '@/lib/emailParticipants';
import { isTrustedEnvelopeSender } from '@/lib/inbound/senderPolicy';
import { receivedCalendarDate, routeEmailPost } from '@/lib/inbound/routing';
import { resolveInternalPic } from '@/lib/assignmentOptions';
import { buildThreadUpdate, matchThreadPost, normalizeThreadSubject, indexCompletedEmailRows, type ThreadPost } from './reconcile';

const APP_STATE_KEY = 'gmail_last_history_id';
const LEGACY_APP_STATE_KEYS = ['gmail_…_history_id', 'gmail_…y_id'] as const;
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];

export type PollResult = {
  scanned: number;
  ingested: number;
  rejected: number;
  errors: number;
  skipped: number;
  updated: number;
};

async function loadThreadPosts(admin: ReturnType<typeof createAdminClient>, threadId: string | null | undefined, subject: string, clientId: string): Promise<ThreadPost[]> {
  const key = normalizeThreadSubject(subject);
  // Gmail groups replies by thread ID. Subject matching also catches internal
  // re-forwards, which Gmail can place in a separate thread.
  const escaped = key.replace(/[\\%_]/g, '\\$&');
  const [threadRows, subjectRows] = await Promise.all([
    threadId ? admin.from('email_ingests').select('id, subject, raw_payload').eq('raw_payload->>threadId', threadId).limit(200) : Promise.resolve({ data: [], error: null }),
    key ? admin.from('email_ingests').select('id, subject, raw_payload').ilike('subject', `%${escaped}`).limit(200) : Promise.resolve({ data: [], error: null })
  ]);
  if (threadRows.error || subjectRows.error) throw new Error('Could not load email thread history');
  if (threadRows.data?.length === 200 || subjectRows.data?.length === 200) throw new Error('Email thread context exceeds safe limit; review required');
  const ids = [...new Set([
    ...(threadRows.data || []),
    ...(subjectRows.data || []).filter(row => normalizeThreadSubject(row.subject || '') === key)
  ].map(row => row.id))];
  if (!ids.length) return [];
  const { data, error } = await admin.from('posts').select('id,title,publish_date,notes,status,updated_at,source_meta')
    .eq('client_id', clientId).in('source_meta->>ingest_id', ids)
    .is('source_meta->>duplicate_of', null).order('created_at').limit(200);
  if (error || data?.length === 200) throw new Error('Could not load complete thread posts');
  return (data || []) as ThreadPost[];
}

/**
 * Process-level mutex: only one pollGmail() runs at a time across the whole
 * Node process. On Railway, multiple Next.js server workers / hot-reload
 * edge cases have been seen to fire pollGmail() 5–10 times in 250 ms. Without
 * this, the dedupe-by-gmail_id check below still saves us (we won't double-
 * insert), but we'd waste 5–10× the API quota and AI calls per minute. With
 * this, concurrent invocations return immediately with a "skipped" result.
 *
 * Stored on globalThis so it survives Next.js module re-evaluation.
 */
declare global {
  // eslint-disable-next-line no-var
  var __sonyPollInFlight: Promise<PollResult> | null | undefined;
}

function getAuth(): JWT {
  const email = process.env.GMAIL_SA_EMAIL;
  const key = (process.env.GMAIL_SA_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const subject = process.env.GMAIL_USER;
  if (!email || !key || !subject) {
    throw new Error(
      'GMAIL_SA_EMAIL, GMAIL_SA_PRIVATE_KEY, and GMAIL_USER must all be set'
    );
  }
  return new google.auth.JWT({
    email,
    key,
    scopes: SCOPES,
    subject // impersonate this mailbox
  });
}

async function getHistoryId(admin: ReturnType<typeof createAdminClient>): Promise<string | null> {
  const keys: string[] = [APP_STATE_KEY, ...LEGACY_APP_STATE_KEYS];
  const { data } = await admin
    .from('app_state')
    .select('key, value, updated_at')
    .in('key', keys)
    .order('updated_at', { ascending: false });
  if (!data || data.length === 0) return null;

  const canonical = data.find(row => row.key === APP_STATE_KEY);
  return canonical?.value || data[0]?.value || null;
}

async function setHistoryId(admin: ReturnType<typeof createAdminClient>, id: string) {
  await admin
    .from('app_state')
    .upsert({ key: APP_STATE_KEY, value: id, updated_at: new Date().toISOString() });
}

async function listRecentInboxMessageIds(
  gmail: gmail_v1.Gmail,
  maxResults: number
): Promise<string[]> {
  const res = await gmail.users.messages.list({
    userId: 'me',
    maxResults,
    labelIds: ['INBOX']
  });
  return (res.data.messages || []).map(m => m.id!).filter(Boolean);
}

function isInvalidHistoryIdError(error: any): boolean {
  const status = error?.response?.status;
  const reason = error?.response?.data?.error?.errors?.[0]?.reason;
  const message = String(error?.message || '');
  const details = JSON.stringify(error?.response?.data || {});
  return (
    status === 404 ||
    reason === 'notFound' ||
    /history/i.test(message) ||
    /history/i.test(details)
  );
}

async function fetchNewMessageIds(
  gmail: gmail_v1.Gmail,
  startHistoryId: string | null
): Promise<{ ids: string[]; latestHistoryId: string | null }> {
  // First run (no historyId) → just grab the most recent 20 messages
  if (!startHistoryId) {
    return {
      ids: await listRecentInboxMessageIds(gmail, 20),
      latestHistoryId: null
    };
  }

  // Subsequent runs → use history API for incremental changes
  const res = await gmail.users.history.list({
    userId: 'me',
    startHistoryId,
    historyTypes: ['messageAdded'],
    labelId: 'INBOX'
  });
  const ids = new Set<string>();
  let latest: string | null = startHistoryId;
  for (const h of res.data.history || []) {
    for (const m of h.messagesAdded || []) {
      if (m.message?.id) ids.add(m.message.id);
    }
    if (h.id) latest = h.id;
  }
  return { ids: Array.from(ids), latestHistoryId: latest };
}

async function getMessage(gmail: gmail_v1.Gmail, id: string) {
  const res = await gmail.users.messages.get({
    userId: 'me',
    id,
    format: 'full'
  }, { timeout: 15_000, retry: false });
  return res.data;
}

/** Read only the mailbox message linked to an authorized calendar post. */
export async function readLinkedEmail(gmailId: string): Promise<{ subject: string; body: string }> {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(gmailId)) throw new Error('Invalid linked message');
  const gmail = google.gmail({ version: 'v1', auth: getAuth() });
  const { data } = await gmail.users.messages.get(
    { userId: 'me', id: gmailId, format: 'full' },
    { timeout: 15_000, retry: false }
  );
  if (!isTrustedEnvelopeSender(header(data.payload?.headers, 'From'))) {
    throw new Error('Untrusted linked message');
  }
  return { subject: header(data.payload?.headers, 'Subject'), body: bodyFromPayload(data.payload) };
}

function header(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string {
  return (headers || []).find(h => (h.name || '').toLowerCase() === name.toLowerCase())?.value || '';
}

/**
 * Recursively extract the best text body from a Gmail message payload.
 *
 * Preference order:
 *  1. text/plain at any depth
 *  2. text/html at any depth (will be returned as-is, the AI tolerates HTML)
 *  3. If the only meaningful content is a non-text part (PDF, image, doc),
 *     return a synthetic placeholder so parseEmail doesn't get an empty
 *     body. The placeholder mentions the filename + mime type so the AI
 *     can create a post with notes='PDF brief: see email' and a human
 *     can pick it up from staging. This fixes the 2026-06-25 incident
 *     where Raymond Kwan's 'Sony DI CX64130' email had body=''
 *     (multipart/mixed with a PDF attachment and empty text parts), so
 *     parseEmail hung on an empty body and the row got stuck as
 *     'pending' forever.
 */
function bodyFromPayload(payload: gmail_v1.Schema$MessagePart | undefined): string {
  if (!payload) return '';

  // Collect candidates by walking the part tree. We want the smallest
  // text part that has actual content (so a 5KB plain-text brief wins
  // over a 200KB HTML footer with the same content). Recurse into
  // multipart/* containers.
  type Candidate = { mime: string; data: string; depth: number };
  const candidates: Candidate[] = [];
  const nonTextParts: string[] = [];

  function walk(p: gmail_v1.Schema$MessagePart | undefined, depth: number) {
    if (!p) return;
    const mt = (p.mimeType || '').toLowerCase();
    if ((mt === 'text/plain' || mt === 'text/html') && p.body?.data) {
      candidates.push({ mime: mt, data: p.body.data, depth });
    } else if (
      p.filename &&
      p.body?.attachmentId &&
      !mt.startsWith('multipart/')
    ) {
      // Real attachment (has filename + attachmentId, not a multipart container)
      nonTextParts.push(`${p.filename} (${mt || 'unknown'})`);
    }
    for (const child of p.parts || []) walk(child, depth + 1);
  }
  walk(payload, 0);

  const plain = candidates.filter(c => c.mime === 'text/plain');
  const html = candidates.filter(c => c.mime === 'text/html');

  // Prefer text/plain over text/html; among ties, prefer the smallest
  // (usually the brief, not the full HTML with quotes/signatures).
  if (plain.length > 0) {
    plain.sort((a, b) => a.data.length - b.data.length);
    const plainText = Buffer.from(plain[0].data, 'base64').toString('utf8');

    // Always preserve HTML column alignment for planning tables. Plain-text
    // bodies can lose both merged cells and the first-draft column; requiring
    // asterisk-wrapped headers previously let these tables slip through.
    if (html.length > 0) {
      // Fall back to HTML + table conversion
      html.sort((a, b) => a.data.length - b.data.length);
      const htmlText = Buffer.from(html[0].data, 'base64').toString('utf8');
      const tables = htmlTablesToMarkdown(htmlText);
      if (tables.some(table => planningDateRows(table.md).length > 0)) {
        let next = htmlText;
        for (let i = tables.length - 1; i >= 0; i--) {
          const t = tables[i];
          next = next.slice(0, t.startIndex) + '\n' + t.md + '\n' + next.slice(t.endIndex);
        }
        // Strip remaining HTML for cleanliness
        return stripHtml(next).trim();
      }
    }

    return plainText;
  }
  if (html.length > 0) {
    html.sort((a, b) => a.data.length - b.data.length);
    return Buffer.from(html[0].data, 'base64').toString('utf8');
  }

  // No text body found. If there are attachments, return a placeholder
  // so parseEmail can at least create a post with a note about the
  // attachment. Otherwise return empty (parseEmail will mark it
  // 'irrelevant').
  if (nonTextParts.length > 0) {
    return (
      `[This email has no text body. The brief is in the following attachment(s): ` +
      nonTextParts.join(', ') +
      `. Please ask the human reviewer to open the attachment and fill in the post details manually.]`
    );
  }
  return '';
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<p[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

type LoggedEmail = {
  id: string;
  received_at: string;
  raw_payload: Record<string, any>;
  parsed: any;
};

async function recordIngestFailure(admin: ReturnType<typeof createAdminClient>, id: string, cause: unknown) {
  const { error } = await admin.from('email_ingests').update({
    status: 'error',
    error: cause instanceof Error ? cause.message.slice(0, 500) : 'Email processing failed.'
  }).eq('id', id);
  if (error) throw new Error('Could not record the email processing failure');
}

async function processLoggedEmail(
  admin: ReturnType<typeof createAdminClient>, ingest: LoggedEmail,
  msg: gmail_v1.Schema$Message, result: PollResult
) {
  const id: string = ingest.raw_payload.gmail_id;
  const from = header(msg.payload?.headers, 'From');
  if (!isTrustedEnvelopeSender(from)) throw new Error('The sender is no longer allowed for email intake');
  const subject = header(msg.payload?.headers, 'Subject');
  const body = bodyFromPayload(msg.payload);
  const effectiveFrom = inferEffectiveFrom(from, body);
  // 3. resolve client (v1: only SONY)
  const { data: clientRow } = await admin
    .from('clients')
    .select('id')
    .eq('slug', 'sony')
    .single();
  if (!clientRow) throw new Error('SONY client not found');

  const threadPosts = (await loadThreadPosts(admin, msg.threadId, subject, clientRow.id))
    .filter(post => post.source_meta?.gmail_id !== id);
  const receivedAt = msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : ingest.received_at;
  const { data: existingRows, error: lookupError } = await admin.from('posts')
    .select('id,status,source_meta').eq('client_id', clientRow.id)
    .eq('source', 'email').eq('source_meta->>gmail_id', id);
  if (lookupError) throw new Error('Could not check for posts already created by this email');
  const previous = ParseResultSchema.safeParse(ingest.parsed);
  if (existingRows?.length && !previous.success) {
    throw new Error('This email already created posts, but its original parse is missing. Review the source email manually.');
  }
  const ai = previous.success ? previous.data : await parseEmail({
    from, subject, body, receivedAt, existingPosts: threadPosts
  });
  const completed = indexCompletedEmailRows(existingRows ?? [], ai.posts.length);
  const savedMatches = ingest.parsed?.matched_post_ids;
  const matches = ai.posts.map((item, index) => {
    if (completed.has(index)) return null;
    if (!Array.isArray(savedMatches)) return matchThreadPost(item, threadPosts);
    const savedId = savedMatches[index];
    return savedId ? matchThreadPost({ ...item, existing_post_id: savedId }, threadPosts) : null;
  });
  const parsed = {
    ...ai,
    matched_post_ids: Array.isArray(savedMatches) ? savedMatches : matches.map(post => post?.id ?? null),
    matched_post_versions: Array.isArray(ingest.parsed?.matched_post_versions)
      ? ingest.parsed.matched_post_versions : matches.map(post => post?.updated_at ?? null)
  };
  // Persist row order and match decisions before the first side effect.
  const { error: planError } = await admin.from('email_ingests')
    .update({ parsed, matched_client_id: clientRow.id }).eq('id', ingest.id);
  if (planError) throw new Error('Could not save the email processing plan');

  // 4. One email can describe multiple posts (planning table with
  //    one row per post, numbered briefs, etc.). The AI returns an
  //    array — we create one staging/calendar post per item. Empty
  //    array = irrelevant email (out-of-office, calendar invite).
  if (ai.posts.length === 0) {
    const { error } = await admin
      .from('email_ingests')
      .update({
        status: 'rejected',
        parsed,
        matched_client_id: clientRow.id,
        error: null
      })
      .eq('id', ingest.id);
    if (error) throw new Error('Could not finalize email processing');
    result.rejected++;
    return;
  }

  const createdPostIds: string[] = [];
  let lastError: string | null = null;
  let calendarPostCount = 0;
  let stagingPostCount = 0;
  let primaryPostId: string | null = null;

  for (let i = 0; i < ai.posts.length; i++) {
    const alreadyCreated = completed.get(i);
    if (alreadyCreated) {
      createdPostIds.push(alreadyCreated.id);
      primaryPostId ??= alreadyCreated.id;
      if (alreadyCreated.status === 'staging') stagingPostCount++;
      continue;
    }
    const item = ai.posts[i];
    const existingPost = matches[i];
    if (existingPost) {
      const patch = buildThreadUpdate(existingPost, item, id, subject);
      if (patch) {
        if (parsed.matched_post_versions[i] !== existingPost.updated_at) {
          lastError = 'A matching post changed after this email was processed. Review the requested change manually.';
          continue;
        }
        const { data: updated, error } = await admin.from('posts').update(patch)
          .eq('id', existingPost.id).eq('client_id', clientRow.id)
          .eq('updated_at', existingPost.updated_at).select('id').maybeSingle();
        if (error || !updated) {
          lastError = error?.message || 'Post changed during email update; review required';
          continue;
        }
        result.updated++;
      } else {
        result.skipped++;
      }
      createdPostIds.push(existingPost.id);
      if (!primaryPostId) primaryPostId = existingPost.id;
      continue;
    }
    const normalizedMentions = normalizeMentionedPeople(
      {
        mentioned_internal: item.mentioned_internal,
        mentioned_client: item.mentioned_client
      },
      effectiveFrom
    );
    const route = routeEmailPost(item, receivedCalendarDate(receivedAt));
    const hasDate = !!route.publishDate;
    const hasTitle = !!item.title;

    // Defensive: if a row has NO date AND the title matches the email
    // subject (after stripping common reply/forward prefixes), this
    // is almost certainly a parser regression (the model returned a
    // single fake post with the subject as the title, instead of an
    // array of real posts from a planning table). Skip it rather
    // than creating a confusing staging post that looks like a real
    // brief but isn't. The real posts from this email — if any —
    // will have proper titles and dates. This is the safety net
    // for the 2026-06-16 incident where one Jul 2026 planning email
    // produced 5 real posts + 1 orphan staging post titled
    // "Sony PE Social Post Planning Jul 2026".
    const stripPrefix = (s: string) => s.replace(/^\s*(re|fwd|fw)\s*:\s*/i, '').trim();
    const titleIsSubject =
      !!item.title && !!subject &&
      stripPrefix(item.title).toLowerCase() === stripPrefix(subject).toLowerCase();
    if (!hasDate && titleIsSubject) {
      console.warn(
        `[inbound] skipping suspicious row: title matches email subject ` +
        `and date is null (gmail_id=${id}, row=${i}, total=${ai.posts.length}, ` +
        `subject=${JSON.stringify(subject)})`
      );
      continue;
    }

    const itemConfidence = typeof item.confidence === 'number' ? item.confidence : 0.5;
    const itemWarnings = Array.isArray(item.parse_warnings) ? item.parse_warnings : [];
    const postStatus = route.status;
    const routedReason = route.reason;

    const normalizedCategory = normalizeCategories(item.category);
    const { data: post, error: postErr } = await admin
      .from('posts')
      .insert({
        client_id: clientRow.id,
        title: item.title || subject || '(untitled)',
        platform: normalizePlatforms(item.platform, ['IG']),
        category: normalizedCategory.length > 0 ? normalizedCategory : null,
        publish_date: route.publishDate,
        quota_month: null, // Quota follows publish_date, including after rescheduling.
        // The two date columns from the planning table (Request Date
        // = copy delivery deadline; Target Launch Date = column the
        // client wrote in). Useful even when publish_date is null
        // — gives the human reviewer the delivery deadline.
        target_launch_date: item.target_launch_date || null,
        request_date: item.request_date || null,
        status: postStatus,
        designer: item.designer || null,
        copy_writer: item.copy_writer || null,
        internal_pic: resolveInternalPic(item.internal_pic, from),
        client_pic: item.client_pic || null,
        notes: item.notes,
        source: 'email',
        source_meta: {
          ingest_id: ingest.id,
          from,
          effective_from: effectiveFrom,
          subject,
          gmail_id: id,
          thread_id: msg.threadId,
          row_index: i,
          total_rows: ai.posts.length,
          mentioned_internal: normalizedMentions.mentioned_internal,
          mentioned_client: normalizedMentions.mentioned_client,
          confidence: itemConfidence,
          parse_warnings: itemWarnings,
          target_launch_date: item.target_launch_date || null,
          request_date: item.request_date || null,
          first_draft_date: item.first_draft_date || null,
          target_launch_date_raw: item.target_launch_date_raw,
          launch_date_unresolved: item.launch_date_unresolved,
          received_date: receivedCalendarDate(receivedAt),
          publish_date_source: item.launch_date_unresolved ? null : item.target_launch_date ? 'target_launch_date' : 'received_date',
          missing: !hasDate && !hasTitle
            ? 'date and title'
            : !hasDate
            ? 'publish date'
            : !hasTitle ? 'title' : null,
          routed_to: postStatus,
          routed_reason: routedReason
        }
      })
      .select()
      .single();

    if (postErr) {
      lastError = postErr.message;
      // Keep going — one bad row shouldn't kill the rest of the email
      continue;
    }
    createdPostIds.push(post.id);
    if (route.publishDate) calendarPostCount++;
    else stagingPostCount++;
    if (!primaryPostId) primaryPostId = post.id;
  }

  // Tag the ingest
  // Launch dates and received-date fallbacks are both placed on the calendar.
  const status = lastError || createdPostIds.length === 0
    ? 'error'
    : stagingPostCount === 0 ? 'created' : 'rejected';
  const errMsg = lastError || (createdPostIds.length === 0
    ? (lastError || `Parsed ${ai.posts.length} post(s) but none inserted`)
    : stagingPostCount > 0
    ? `Parsed ${ai.posts.length} post(s); ${stagingPostCount} launch date(s) need verification (in staging)`
    : null);

  const { error: finalizeError } = await admin
    .from('email_ingests')
    .update({
      status,
      parsed,
      matched_client_id: clientRow.id,
      created_post_id: primaryPostId,
      error: errMsg
    })
    .eq('id', ingest.id);

  if (finalizeError) throw new Error('Could not finalize email processing');
  if (status === 'error') result.errors++;
  result.ingested += calendarPostCount;
  result.rejected += stagingPostCount;
}

export async function retryFailedEmail(ingestId: string): Promise<'completed' | 'failed' | 'unavailable'> {
  const admin = createAdminClient();
  const { data: ingest, error } = await admin.from('email_ingests')
    .select('id, received_at, raw_payload, parsed').eq('id', ingestId).eq('status', 'error').maybeSingle();
  if (error) throw error;
  const gmailId = ingest?.raw_payload?.gmail_id;
  if (!ingest || typeof gmailId !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(gmailId)) return 'unavailable';

  const previousLease = ingest.raw_payload.retry_started_at;
  if (previousLease && Date.now() - Date.parse(previousLease) < 15 * 60_000) return 'unavailable';
  const raw = { ...ingest.raw_payload, retry_started_at: new Date().toISOString() };
  const claim = admin.from('email_ingests').update({ raw_payload: raw })
    .eq('id', ingestId).eq('status', 'error');
  const { data: claimed, error: claimError } = await (previousLease == null
    ? claim.is('raw_payload->>retry_started_at', null)
    : claim.eq('raw_payload->>retry_started_at', previousLease))
    .select('id').maybeSingle();
  if (claimError) throw claimError;
  if (!claimed) return 'unavailable';

  try {
    const gmail = google.gmail({ version: 'v1', auth: getAuth() });
    const msg = await getMessage(gmail, gmailId);
    const result: PollResult = { scanned: 1, ingested: 0, rejected: 0, errors: 0, skipped: 0, updated: 0 };
    await processLoggedEmail(admin, ingest, msg, result);
    return result.errors ? 'failed' : 'completed';
  } catch (cause) {
    await recordIngestFailure(admin, ingestId, cause);
    return 'failed';
  } finally {
    const { error: releaseError } = await admin.from('email_ingests').update({
      raw_payload: { ...raw, retry_started_at: null }
    }).eq('id', ingestId).eq('raw_payload->>retry_started_at', raw.retry_started_at);
    if (releaseError) console.error('[inbound] could not release email retry lease');
  }
}

export async function pollGmail(): Promise<PollResult> {
  // Concurrency guard: if another poll is in flight, skip this one. This
  // protects against self-pinger / cron / route handler all firing at once.
  if (globalThis.__sonyPollInFlight) {
    return { scanned: 0, ingested: 0, rejected: 0, errors: 0, skipped: 1, updated: 0 };
  }

  const run = (async () => {
    const result: PollResult = { scanned: 0, ingested: 0, rejected: 0, errors: 0, skipped: 0, updated: 0 };

    const auth = getAuth();
    const gmail = google.gmail({ version: 'v1', auth });
    const admin = createAdminClient();

    // Preserve the parsed plan and any posts already written after an interrupted poll.
    const staleBefore = new Date(Date.now() - 15 * 60_000).toISOString();
    const { error: recoveryError } = await admin.from('email_ingests')
      .update({ status: 'error', error: 'Processing was interrupted. Retry this email.' })
      .eq('status', 'pending').lt('received_at', staleBefore);
    if (recoveryError) throw new Error('Could not check for interrupted email ingests');

    const startHistoryId = await getHistoryId(admin);
    let newestHistoryId: string | null = startHistoryId;
    let profileHistoryId: string | null = null;

    try {
      const profile = await gmail.users.getProfile({ userId: 'me' });
      profileHistoryId = profile.data.historyId || null;
    } catch (e: any) {
      // If we can't even get the profile, surface the error
      throw new Error(`getProfile failed: ${e.message}`);
    }

    let ids: string[] = [];
    let latestHistoryId: string | null = null;
    try {
      const next = await fetchNewMessageIds(gmail, startHistoryId);
      ids = next.ids;
      latestHistoryId = next.latestHistoryId;
    } catch (e: any) {
      if (!startHistoryId || !isInvalidHistoryIdError(e)) {
        throw new Error(`history.list failed: ${e.message}`);
      }
      // Gmail history ids eventually expire. When that happens, fall back
      // to a recent inbox sweep so we recover the missed mail instead of
      // getting stuck forever on the same stale pointer.
      console.warn(
        `[inbound] stale Gmail historyId ${startHistoryId}; ` +
        'falling back to recent inbox resync'
      );
      ids = await listRecentInboxMessageIds(gmail, 50);
      latestHistoryId = profileHistoryId;
    }
    if (latestHistoryId) newestHistoryId = latestHistoryId;

    // Gmail message IDs sort chronologically; process the brief before replies
    // when a resync returns newest-first inbox results.
    for (const id of ids.sort((a, b) => a.length - b.length || a.localeCompare(b))) {
      result.scanned++;
      // Dedup: skip if we've already logged this Gmail message id.
      // The DB also has a unique constraint (see migration) but checking
      // here first saves the AI parse call entirely.
      const { data: existing, error: dedupeError } = await admin
        .from('email_ingests')
        .select('id')
        .eq('raw_payload->>gmail_id', id)
        .limit(1)
        .maybeSingle();
      if (dedupeError) throw new Error('Could not check whether this email was already logged');
      if (existing) {
        result.skipped++;
        continue;
      }

      const msg = await getMessage(gmail, id);
      const from = header(msg.payload?.headers, 'From');
      const subject = header(msg.payload?.headers, 'Subject');

      // Only supported organization senders may spend model quota or create
      // calendar records. The original sender inside a forwarded body is still
      // captured by inferEffectiveFrom(), but cannot authorize ingestion.
      if (!isTrustedEnvelopeSender(from)) {
        console.warn(`[inbound] rejected untrusted envelope sender for gmail_id=${id}`);
        result.rejected++;
        continue;
      }

      // Record the message before processing so failures can be recovered.
      const { data: ingest, error: logErr } = await admin
        .from('email_ingests')
        .insert({
          from_email: from,
          subject,
          raw_payload: {
            gmail_id: id,
            threadId: msg.threadId,
            historyId: msg.historyId,
            internalDate: msg.internalDate
          },
          status: 'pending'
        })
        .select()
        .single();
      if (logErr?.code === '23505') {
        result.skipped++;
        continue;
      }
      if (logErr || !ingest) throw new Error('Could not log incoming email');

      try {
        await processLoggedEmail(admin, ingest, msg, result);
      } catch (error) {
        await recordIngestFailure(admin, ingest.id, error);
        result.errors++;
      }
    }

    // Logged failures are retried from the inbox, independently of the cursor.
    const final = newestHistoryId || profileHistoryId;
    if (final) await setHistoryId(admin, final);
    return result;
  })();

  globalThis.__sonyPollInFlight = run;
  try {
    return await run;
  } finally {
    if (globalThis.__sonyPollInFlight === run) {
      globalThis.__sonyPollInFlight = null;
    }
  }
}

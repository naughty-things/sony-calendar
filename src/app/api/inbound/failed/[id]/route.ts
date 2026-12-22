import { NextRequest, NextResponse } from 'next/server';
import { isAdminEmail } from '@/lib/auth/config';
import { readLinkedEmail, retryFailedEmail } from '@/lib/inbound/gmail';
import { consumeRateLimit } from '@/lib/security/rateLimit';
import { createServerSupabaseClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const maxDuration = 120;
type Context = { params: Promise<{ id: string }> };

async function authorize(params: Context['params']) {
  const supabase = await createServerSupabaseClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user || !isAdminEmail(user.email)) return { response: NextResponse.json({ error: 'Admin sign-in required.' }, { status: user ? 403 : 401 }) };
  const { id } = await params;
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) {
    return { response: NextResponse.json({ error: 'Email ingest not found.' }, { status: 404 }) };
  }
  return { id, supabase, user };
}

export async function GET(_request: NextRequest, { params }: Context) {
  const access = await authorize(params);
  if (access.response) return access.response;
  const { data, error } = await access.supabase.from('email_ingests')
    .select('gmail_id:raw_payload->>gmail_id').eq('id', access.id).eq('status', 'error').maybeSingle();
  if (error) return NextResponse.json({ error: 'Could not load the email record.' }, { status: 503 });
  if (!data?.gmail_id) return NextResponse.json({ error: 'Source email unavailable.' }, { status: 404 });
  try {
    const email = await readLinkedEmail(data.gmail_id);
    return NextResponse.json({ ...email, body: email.body.slice(0, 60000) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Could not open the source email.' }, { status: 502 });
  }
}

export async function POST(request: NextRequest, { params }: Context) {
  if (request.headers.get('sec-fetch-site') === 'cross-site') {
    return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
  }
  const access = await authorize(params);
  if (access.response) return access.response;
  if (!consumeRateLimit(`email-retry:${access.user.id}`, 5, 60_000).allowed) {
    return NextResponse.json({ error: 'Too many retries. Try again in a minute.' }, { status: 429 });
  }
  try {
    const result = await retryFailedEmail(access.id);
    if (result === 'unavailable') {
      return NextResponse.json({ error: 'The email is already being retried or is no longer available for retry.' }, { status: 409 });
    }
    return NextResponse.json({ completed: result === 'completed' });
  } catch {
    return NextResponse.json({ error: 'Could not retry this email. Please try again.' }, { status: 503 });
  }
}

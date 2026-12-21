export type EmailPostRoute = {
  publishDate: string | null;
  status: 'staging' | 'in_progress' | 'client_review';
  reason: string;
};

type EmailPostRoutingInput = {
  launch_date_unresolved?: boolean;
  publish_date?: string | null;
  target_launch_date?: string | null;
  title?: string | null;
  confidence?: number | null;
  parse_warnings?: string[] | null;
};

export function receivedCalendarDate(receivedAt: string): string {
  const date = new Date(receivedAt);
  if (Number.isNaN(date.getTime())) throw new Error('Invalid email received timestamp');
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/**
 * Put dated email tasks on the calendar while keeping ambiguous, incomplete
 * work in a reviewable status. Missing target launch dates use the email received date in Hong Kong.
 */
export function routeEmailPost(item: EmailPostRoutingInput, receivedDate = receivedCalendarDate(new Date().toISOString())): EmailPostRoute {
  if (item.launch_date_unresolved) {
    return { publishDate: null, status: 'staging', reason: 'provided launch date needs verification; received-date fallback blocked' };
  }
  const publishDate = item.target_launch_date || receivedDate;
  const hasTitle = !!item.title?.trim();
  const confidence = typeof item.confidence === 'number' ? item.confidence : 0.5;
  const warnings = Array.isArray(item.parse_warnings) ? item.parse_warnings : [];

  if (!item.target_launch_date) {
    return { publishDate, status: 'in_progress', reason: 'no concrete target launch date; defaulted to email received date (Hong Kong)' };
  }

  if (hasTitle && confidence >= 0.7 && warnings.length === 0) {
    return {
      publishDate,
      status: 'client_review',
      reason: 'clear launch date and complete high-confidence brief'
    };
  }

  return {
    publishDate,
    status: 'in_progress',
    reason: !hasTitle
      ? 'launch date found but title needs staff review'
      : warnings.length > 0
      ? `launch date found with ${warnings.length} parse warning(s); placed on calendar for review`
      : `launch date found with lower confidence (${confidence}); placed on calendar for review`
  };
}

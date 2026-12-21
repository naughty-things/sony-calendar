import type { ParseResult } from './parseEmailSchema.ts';

export type PlanningDateRow = {
  table_index: number;
  row_index: number;
  content: string;
  request: string;
  launch: string;
  draft: string;
};

// Read the expanded HTML-to-Markdown grid, never the flattened email text.
export function planningDateRows(body: string): PlanningDateRow[] {
  const result: PlanningDateRow[] = [];
  let headers: string[] = [];
  let tableIndex = -1;
  let rowIndex = 0;
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim());
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) { headers = []; continue; }
    const row = cells(line);
    if (!headers.length) { headers = row; tableIndex++; rowIndex = 0; continue; }
    if (row.every(s => /^:?-+:?$/.test(s))) continue;
    const column = (pattern: RegExp) => headers.findIndex(h => pattern.test(h));
    const launch = column(/^(?:target\s+)?launch\s+date$|^post\s+date$/i);
    const value = (index: number) => index < 0 ? '' : row[index] || '';
    if (launch >= 0) result.push({
      table_index: tableIndex, row_index: rowIndex,
      content: value(column(/content\s*focus|^content$|^title$/i)),
      request: value(column(/^request\s+date$/i)),
      launch: value(launch),
      draft: value(column(/(?:1\s*st|first)\s+draft|copy\s+delivery/i))
    });
    rowIndex++;
  }
  return result;
}

export function columnDate(value: string, receivedDate: string): string | null {
  const clean = value.trim().replace(/\s*\((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\)\s*$/i, '').trim();
  const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
  let year = Number(receivedDate.slice(0, 4));
  let month: number;
  let day: number;
  const iso = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const named = clean.match(/^(?:(\d{1,2})[\s\p{Dash_Punctuation}]+([A-Za-z]+)|([A-Za-z]+)[\s\p{Dash_Punctuation}]+(\d{1,2}))(?:[\s,\p{Dash_Punctuation}]+(\d{4}))?$/u);
  const chinese = clean.match(/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日?$/);
  if (iso) { year = +iso[1]; month = +iso[2]; day = +iso[3]; }
  else if (named) {
    month = months.indexOf((named[2] || named[3]).slice(0, 3).toLowerCase()) + 1;
    day = +(named[1] || named[4]);
    if (named[5]) year = +named[5];
    // A January launch in a December email belongs to the following year.
    else if (+receivedDate.slice(5, 7) === 12 && month === 1) year++;
  } else if (chinese) {
    month = +chinese[2]; day = +chinese[3];
    if (chinese[1]) year = +chinese[1];
    else if (+receivedDate.slice(5, 7) === 12 && month === 1) year++;
  } else return null; // ASAP, TBC, blanks and ambiguous numeric formats aren't dates.
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

// These cells explicitly provide no launch date. Any other non-empty value
// must be parsed or reviewed, never silently replaced with the received day.
export function isMissingLaunchDate(value: string): boolean {
  return /^(?:|asap|as soon as possible|tbc|tbd|tba|n\/?a|to be confirmed|to be advised|[-–—])$/i.test(value.trim());
}

export function applyTableDates(parsed: ParseResult, rows: PlanningDateRow[], receivedDate: string): ParseResult {
  if (!rows.length) return parsed;
  return { ...parsed, posts: parsed.posts.map(post => {
    const row = rows.find(r => r.table_index === post.source_table_index && r.row_index === post.source_row_index);
    // A prose-only reply can change a launch date; it must not inherit an old quoted table.
    if (!row && post.existing_post_id) return post;
    if (!row) return { ...post, publish_date: null, target_launch_date: null, launch_date_unresolved: true,
      parse_warnings: [...post.parse_warnings, 'Could not verify launch column against a source table row; launch date needs review.'] };
    const launch = columnDate(row.launch, receivedDate);
    const unresolved = !launch && !isMissingLaunchDate(row.launch);
    return { ...post, publish_date: launch, target_launch_date: launch,
      target_launch_date_raw: row.launch, launch_date_unresolved: unresolved,
      request_date: columnDate(row.request, receivedDate), first_draft_date: columnDate(row.draft, receivedDate),
      parse_warnings: launch ? post.parse_warnings : [...post.parse_warnings, unresolved
        ? `Target launch date ${JSON.stringify(row.launch)} could not be parsed; needs review, received-date fallback blocked.`
        : 'No concrete target launch date in source column; using received date.'] };
  }) };
}

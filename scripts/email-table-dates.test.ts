import test from 'node:test';
import assert from 'node:assert/strict';
import { htmlTableToMarkdown } from '../src/lib/ai/htmlTable.ts';
import { planningDateRows, applyTableDates, columnDate } from '../src/lib/ai/tableDates.ts';
import { ParseResultSchema } from '../src/lib/ai/parseEmailSchema.ts';
import { receivedCalendarDate, routeEmailPost } from '../src/lib/inbound/routing.ts';

// Mirrors the December 10 email's three date columns and merged request cell.
const html = `<table><tr><td>Post</td><td>Request Date</td><td>Target Launch Date</td><td>Target 1<sup>st</sup> draft Date</td><td>Cate.</td><td>Format</td><td>Content Focus</td></tr>
<tr><td>2</td><td rowspan="2">Dec 12</td><td>ASAP</td><td>ASAP</td><td rowspan="2">My Sony Studio</td><td rowspan="2">FBIG Wall Post</td><td>Sports Tennis Open workshop</td></tr>
<tr><td>3</td><td>21 Dec</td><td>12 Dec</td><td>Videography workshop</td></tr></table>`;
const rows = planningDateRows(htmlTableToMarkdown(html));
const post = (row: number) => ({ source_table_index: 0, source_row_index: row,
  title: row ? 'Videography workshop' : 'Sports Tennis Open workshop',
  publish_date: '2026-12-12', target_launch_date: '2026-12-12', request_date: '2026-12-21',
  platform: ['IG', 'FB'], category: ['DI'], notes: null, confidence: .9 });

test('source columns override AI-swapped launch, request and first-draft dates', () => {
  assert.equal(rows.length, 2);
  assert.equal(rows[1].request, 'Dec 12');
  const result = applyTableDates(ParseResultSchema.parse({ posts: [post(0), post(1)], email_summary: null }), rows, '2026-12-10');
  const [tennis, video] = result.posts;
  assert.equal(tennis.target_launch_date, null);
  assert.equal(tennis.publish_date, null);
  assert.equal(tennis.request_date, '2026-12-12');
  assert.equal(video.target_launch_date, '2026-12-21');
  assert.equal(video.publish_date, '2026-12-21');
  assert.equal(video.request_date, '2026-12-12');
  assert.equal(video.first_draft_date, '2026-12-12');
  assert.equal(routeEmailPost(tennis, '2026-12-10').publishDate, '2026-12-10');
  assert.equal(routeEmailPost(video, '2026-12-10').publishDate, '2026-12-21');
});

test('missing row evidence cannot promote a draft date into a launch date', () => {
  const result = applyTableDates(ParseResultSchema.parse({ posts: [{ ...post(1), source_row_index: 99 }], email_summary: null }), rows, '2026-12-10');
  assert.equal(result.posts[0].target_launch_date, null);
  assert.equal(routeEmailPost(result.posts[0], '2026-12-10').publishDate, null);
  assert.equal(routeEmailPost(result.posts[0], '2026-12-10').status, 'staging');
});

test('unknown launches use original received day in Hong Kong, including midnight and delayed ingestion', () => {
  assert.equal(receivedCalendarDate('2026-12-09T16:30:00Z'), '2026-12-10');
  const date = receivedCalendarDate('2026-12-09T14:00:00Z');
  for (const item of [{}, { target_launch_date: null }, { publish_date: '2026-12-12', target_launch_date: null }]) {
    const route = routeEmailPost(item, date);
    assert.equal(route.publishDate, '2026-12-09');
    assert.equal(route.status, 'in_progress');
  }
});

test('prose-only replies retain explicit launch changes despite quoted historical tables', () => {
  const original = { ...post(1), existing_post_id: '0f85f9f4-889a-4634-a5ac-b6cb2cba16e1', source_table_index: null, source_row_index: null, target_launch_date: '2026-12-22', publish_date: '2026-12-22', changed_fields: ['publish_date', 'target_launch_date'] };
  const result = applyTableDates(ParseResultSchema.parse({ posts: [original], email_summary: null }), rows, '2026-12-10');
  assert.equal(result.posts[0].publish_date, '2026-12-22');
});

test('column dates reject vague and invalid values without borrowing event dates', () => {
  for (const value of ['ASAP', 'TBC', '', '31 Feb', '12/1']) assert.equal(columnDate(value, '2026-12-10'), null);
  assert.equal(columnDate('21 Dec', '2026-12-10'), '2026-12-21');
  assert.equal(columnDate('4 Jan', '2026-12-10'), '2027-01-04');
});

test('Lucky Bag table uses hyphenated launch date rather than received date or campaign start', () => {
  const luckyBag = `<table><tr><td>Post</td><td>Request Date</td><td>Target Launch Date</td><td>Content Focus</td><td>Promotion/ Message</td></tr>
<tr><td>3</td><td>21-Dec</td><td>31-Dec</td><td>Lucky bag promotion</td><td>1 – 10 Jan 2027 (Go-live: 1 Jan at 00:00)</td></tr></table>`;
  const source = planningDateRows(htmlTableToMarkdown(luckyBag));
  const result = applyTableDates(ParseResultSchema.parse({ posts: [post(0)], email_summary: null }), source, '2026-12-21');
  const parsed = result.posts[0];
  assert.equal(parsed.target_launch_date, '2026-12-31');
  assert.equal(parsed.publish_date, '2026-12-31');
  assert.equal(parsed.request_date, '2026-12-21');
  assert.equal(parsed.target_launch_date_raw, '31-Dec');
  assert.equal(parsed.launch_date_unresolved, false);
  assert.equal(routeEmailPost(parsed, '2026-12-21').publishDate, '2026-12-31');
});

test('named dates accept hyphens, explicit years, and normal whitespace', () => {
  for (const value of ['31-Dec', '31-Dec-2026', '31-December-2026', 'Dec-31-2026', '31 – Dec', '31 Dec', '31-Dec (Thu)']) {
    assert.equal(columnDate(value, '2026-12-21'), '2026-12-31', value);
  }
  assert.equal(columnDate('4-Jan', '2026-12-21'), '2027-01-04');
  assert.equal(columnDate('4-Jan-2026', '2026-12-21'), '2026-01-04');
  assert.equal(columnDate('2026-12-31', '2026-12-21'), '2026-12-31');
});

test('supplied but unparseable launch dates stay in staging, never on received day', () => {
  for (const value of ['31/12', '31-Feb', '31-Dec or 1-Jan', 'next Thursday']) {
    const source = [{ ...rows[0], launch: value }];
    const result = applyTableDates(ParseResultSchema.parse({ posts: [post(0)], email_summary: null }), source, '2026-12-21');
    const parsed = result.posts[0];
    assert.equal(parsed.target_launch_date_raw, value);
    assert.equal(parsed.launch_date_unresolved, true);
    const route = routeEmailPost(parsed, '2026-12-21');
    assert.equal(route.publishDate, null, value);
    assert.equal(route.status, 'staging');
    assert.match(route.reason, /fallback blocked/);
  }
});

test('genuinely missing or unspecified launch dates still use received-date policy', () => {
  for (const value of ['', 'ASAP', 'TBC', 'TBD', 'TBA', 'N/A', '—']) {
    const source = [{ ...rows[0], launch: value }];
    const result = applyTableDates(ParseResultSchema.parse({ posts: [post(0)], email_summary: null }), source, '2026-12-21');
    assert.equal(result.posts[0].launch_date_unresolved, false, value);
    assert.equal(routeEmailPost(result.posts[0], '2026-12-21').publishDate, '2026-12-21', value);
  }
});

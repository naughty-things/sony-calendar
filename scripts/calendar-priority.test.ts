import assert from 'node:assert/strict';
import test from 'node:test';
import { calendarDay, hongKongDateKey } from '../src/lib/calendarDate.ts';
import { indexCompletedEmailRows } from '../src/lib/inbound/reconcile.ts';

test('calendar today rolls over at midnight in Hong Kong', () => {
  assert.equal(hongKongDateKey(new Date('2026-12-21T15:59:59Z')), '2026-12-21');
  assert.equal(hongKongDateKey(new Date('2026-12-21T16:00:00Z')), '2026-12-22');
  const day = calendarDay('2027-01-01');
  assert.deepEqual([day.getFullYear(), day.getMonth(), day.getDate()], [2027, 0, 1]);
});

test('email recovery keeps completed rows and identifies gaps in the original plan', () => {
  const rows = [
    { id: 'edited-post', source_meta: { row_index: 2 } },
    { id: 'original-post', source_meta: { row_index: 0 } }
  ];
  const completed = indexCompletedEmailRows(rows, 4);
  assert.equal(completed.get(2)?.id, 'edited-post');
  assert.deepEqual([0, 1, 2, 3].filter(index => !completed.has(index)), [1, 3]);
});

test('email recovery refuses incomplete or ambiguous legacy row identities', () => {
  for (const indexes of [[undefined], [0, 0], [3], ['0']]) {
    assert.throws(() => indexCompletedEmailRows(indexes.map(row_index => ({ source_meta: { row_index } })), 3),
      /Review the source email manually/);
  }
});

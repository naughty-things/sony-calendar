const hongKongDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit'
});

export function hongKongDateKey(date = new Date()): string {
  const parts = hongKongDate.formatToParts(date);
  const get = (type: string) => parts.find(part => part.type === type)?.value;
  return [get('year'), get('month'), get('day')].join('-');
}

// Calendar grids use local Date objects for arithmetic on date-only values.
export function calendarDay(key: string): Date {
  return new Date(key + 'T00:00:00');
}

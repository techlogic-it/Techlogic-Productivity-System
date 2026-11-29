// C4/C5: live presence badge (Active, Idle, Locked, Signed out, Offline,
// Not reporting) with how long it has been in that state.
export const LIVE_STYLE = {
  active: 'bg-green-100 text-green-800',
  idle: 'bg-amber-100 text-amber-800',
  locked: 'bg-indigo-100 text-indigo-800',
  signed_out: 'bg-gray-100 text-gray-600',
  off: 'bg-gray-100 text-gray-500',
  not_reporting: 'bg-red-100 text-red-800',
};

export function sinceText(since, now = Date.now()) {
  if (!since) return '';
  const min = Math.max(0, Math.round((now - new Date(since).getTime()) / 60000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d`;
}

export function LiveBadge({ live }) {
  if (!live) return null;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${LIVE_STYLE[live.key] || 'bg-gray-100'}`}>{live.status}</span>
      {live.since && <span className="text-xs text-gray-400" title={new Date(live.since).toLocaleString('en-GB')}>{sinceText(live.since)}</span>}
    </span>
  );
}

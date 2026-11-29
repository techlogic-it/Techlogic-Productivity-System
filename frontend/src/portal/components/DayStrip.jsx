import { fmtDur, fmtTime } from '../portalUtils';

// One day as a 24-hour strip (G12): activity coloured by weight, idle grey,
// and periods when the agent was not reporting hatched, so a monitoring gap is
// never mistaken for someone not working. `bands` lets later stories (C4) add
// shaded periods such as Locked; each is { start, end, label, style }.
export const HATCH = { backgroundImage: 'repeating-linear-gradient(45deg, #f59e0b 0 3px, #fef3c7 3px 7px)' };
const WEIGHT_BG = { PRODUCTIVE: '#22c55e', NEUTRAL: '#9ca3af', NON_PRODUCTIVE: '#f87171' };

export default function DayStrip({ date, events = [], gaps = [], bands = [], markers = [] }) {
  const dayStart = new Date(`${date}T00:00:00`).getTime();
  const dayMs = 24 * 3600_000;
  const pos = (s, e) => {
    const a = Math.max(0, new Date(s).getTime() - dayStart);
    const b = Math.min(dayMs, new Date(e).getTime() - dayStart);
    return b > a ? { left: `${(a / dayMs) * 100}%`, width: `${Math.max(0.15, ((b - a) / dayMs) * 100)}%` } : null;
  };
  const gapTotal = gaps.reduce((n, g) => n + (new Date(g.end) - new Date(g.start)) / 1000, 0);

  return (
    <div>
      <div className="relative h-6 bg-gray-100 rounded overflow-hidden">
        {events.map((e) => {
          const p = pos(e.startTime, e.endTime || new Date(new Date(e.startTime).getTime() + (e.durationSec || 0) * 1000));
          if (!p) return null;
          return <div key={e.id} className="absolute top-0 bottom-0" style={{ ...p, background: e.isIdle ? '#e5e7eb' : (WEIGHT_BG[e.resolvedWeight] || '#9ca3af') }} />;
        })}
        {bands.map((b, i) => {
          const p = pos(b.start, b.end);
          return p ? <div key={`b${i}`} className="absolute top-0 bottom-0" style={{ ...p, ...b.style }} title={`${b.label} ${fmtTime(b.start)} to ${fmtTime(b.end)}`} /> : null;
        })}
        {gaps.map((g, i) => {
          const p = pos(g.start, g.end);
          return p ? <div key={`g${i}`} className="absolute top-0 bottom-0 opacity-90" style={{ ...p, ...HATCH }} title={`${g.label}: ${fmtTime(g.start)} to ${fmtTime(g.end)}`} /> : null;
        })}
        {markers.map((m, i) => {
          const p = pos(m.at, new Date(new Date(m.at).getTime() + 1));
          return p ? <div key={`m${i}`} className="absolute top-0 bottom-0 w-0.5 bg-gray-800" style={{ left: p.left }} title={`${m.label} ${fmtTime(m.at)}`} /> : null;
        })}
      </div>
      <div className="flex justify-between text-[10px] text-gray-400 mt-1"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>
      <div className="flex items-center gap-4 mt-2 text-xs text-gray-500 flex-wrap">
        <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm inline-block" style={{ background: WEIGHT_BG.PRODUCTIVE }} /> Productive</span>
        <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm inline-block" style={{ background: WEIGHT_BG.NEUTRAL }} /> Neutral</span>
        <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm inline-block" style={{ background: WEIGHT_BG.NON_PRODUCTIVE }} /> Non-productive</span>
        <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm inline-block bg-gray-200" /> Idle</span>
        <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm inline-block" style={HATCH} /> No data: agent not reporting</span>
        {bands.length > 0 && [...new Map(bands.map((b) => [b.label, b])).values()].map((b) => (
          <span key={b.label} className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm inline-block" style={b.style} /> {b.label}</span>
        ))}
        <span className="ml-auto">Blank = no activity (signed out or PC off)</span>
      </div>
      {gapTotal > 0 && (
        <div className="mt-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
          The agent was not reporting for {fmtDur(gapTotal)} of this day. That time is left out of the productivity figures.
        </div>
      )}
    </div>
  );
}

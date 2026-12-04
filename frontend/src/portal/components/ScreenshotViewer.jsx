// PT-106: full-size screenshot viewer. Opens over the page; next/previous
// with buttons or arrow keys, Esc or the backdrop closes it. Only screenshots
// with an image (url) are passed in: Techlogic staff never get one.
import { useEffect } from 'react';
import { fmtTime } from '../portalUtils';

export default function ScreenshotViewer({ shots, index, onIndex, onClose, appAt }) {
  const shot = shots[index];
  const prev = () => onIndex(Math.max(0, index - 1));
  const next = () => onIndex(Math.min(shots.length - 1, index + 1));

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft') onIndex(Math.max(0, index - 1));
      else if (e.key === 'ArrowRight') onIndex(Math.min(shots.length - 1, index + 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, shots.length, onIndex, onClose]);

  if (!shot) return null;
  const app = appAt ? appAt(shot.capturedAt) : null;
  const navBtn = 'rounded-full bg-white/10 hover:bg-white/25 text-white w-11 h-11 text-2xl leading-none disabled:opacity-30 disabled:hover:bg-white/10';

  return (
    <div className="fixed inset-0 z-50 bg-black/85 flex flex-col" role="dialog" aria-modal="true" aria-label="Screenshot viewer" onClick={onClose}>
      <div className="flex items-center justify-between px-4 py-3 text-white text-sm" onClick={(e) => e.stopPropagation()}>
        <span>
          <span className="font-semibold">{fmtTime(shot.capturedAt)}</span>
          {app && <span className="text-white/70"> · {app}</span>}
          <span className="text-white/50"> · {index + 1} of {shots.length}</span>
        </span>
        <span className="flex items-center gap-3">
          <a href={shot.url} target="_blank" rel="noreferrer" className="text-white/70 hover:text-white underline">Open original</a>
          <button onClick={onClose} className="text-white/80 hover:text-white text-2xl leading-none" aria-label="Close">×</button>
        </span>
      </div>
      <div className="flex-1 min-h-0 flex items-center gap-3 px-3 pb-4">
        <button onClick={(e) => { e.stopPropagation(); prev(); }} disabled={index === 0} className={navBtn} aria-label="Previous">‹</button>
        <div className="flex-1 min-w-0 h-full flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
          <img src={shot.url} alt={`Screenshot at ${fmtTime(shot.capturedAt)}`} className="max-w-full max-h-full object-contain rounded shadow-2xl bg-gray-900" />
        </div>
        <button onClick={(e) => { e.stopPropagation(); next(); }} disabled={index === shots.length - 1} className={navBtn} aria-label="Next">›</button>
      </div>
    </div>
  );
}

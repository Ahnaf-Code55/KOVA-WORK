import { useEffect, useState } from 'react';
import { pickThinkingVerb } from './outputLogic.ts';

export { KOVA_THINKING_VERBS, pickThinkingVerb } from './outputLogic.ts';

export function KovaThinking({
  startedAt,
  label,
  activity,
  compact = false,
  onStop,
}: {
  startedAt?: number;
  label?: string;
  activity?: string;
  compact?: boolean;
  onStop?: () => void;
}) {
  const [verbTick, setVerbTick] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const start = startedAt ?? Date.now();
    setElapsedSec(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    const verbTimer = window.setInterval(() => {
      setVerbTick(prev => prev + 1);
    }, 2400);
    const clockTimer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    }, 500);
    return () => {
      window.clearInterval(verbTimer);
      window.clearInterval(clockTimer);
    };
  }, [startedAt]);

  const verb = pickThinkingVerb(verbTick);

  if (activity) return (
    <div className="kova-thinking kova-thinking-activity" role="status">
      <span>{activity}</span>
      {onStop && <button type="button" className="kova-thinking-stop" onClick={onStop}>Stop</button>}
    </div>
  );

  return (
    <div
      className={compact ? 'kova-thinking kova-thinking-compact' : 'kova-thinking'}
      role="status"
      aria-live="polite"
    >
      <span className="kova-beacon" aria-hidden="true">
        <span className="kova-beacon-seg kova-beacon-a" />
        <span className="kova-beacon-seg kova-beacon-b" />
        <span className="kova-beacon-seg kova-beacon-c" />
      </span>
      <span key={verb} className="kova-thinking-verb">{verb}</span>
      {label ? <span className="kova-thinking-meta">· {label}</span> : null}
      <span className="kova-thinking-time">{elapsedSec}s</span>
      {onStop && (
        <button type="button" className="kova-thinking-stop" onClick={onStop}>
          Stop
        </button>
      )}
    </div>
  );
}

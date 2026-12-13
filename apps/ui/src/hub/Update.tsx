/** The two places an available update is shown: a Hub-wide banner, and the block
 *  inside Settings > Updates. No green here: it means the microphone is open. */
import { formatBytes } from "../engine/settings";
import { offer, type Offer } from "../engine/update";
import { Button } from "./ui";
import type { Update } from "./useUpdate";
import "./update.css";

/** An install is under way, so there is nothing left to choose. */
const underway = (s: Offer) => s.waiting || s.phase === "downloading" || s.phase === "installing";

function message(s: Offer, later: boolean): string {
  if (s.phase === "installing") return `Installing version ${s.version}. OpenVoice will restart.`;
  if (s.phase === "downloading") return `Downloading version ${s.version}.`;
  if (s.waiting) return `Version ${s.version} is downloaded. It will install when you finish dictating.`;
  if (s.skipped) return `You skipped version ${s.version}.`;
  if (later) return `Version ${s.version} is available. No more reminders until OpenVoice restarts.`;
  if (s.phase === "ready") return `Version ${s.version} is downloaded and verified.`;
  return `Version ${s.version} is available. You have ${s.currentVersion}.`;
}

function Progress({ s }: { s: Offer }) {
  if (s.phase !== "downloading") return null;
  const pct = s.total ? Math.min(100, Math.round((s.downloaded / s.total) * 100)) : null;
  return (
    <div className="update-progress">
      {/* No value means indeterminate, which is the truth when the size is unknown. */}
      <progress aria-label={`Downloading version ${s.version}`} max={100} value={pct ?? undefined} />
      <span className="cap">{pct === null ? formatBytes(s.downloaded) : `${pct}% of ${formatBytes(s.total!)}`}</span>
    </div>
  );
}

function Install({ update }: { update: Update }) {
  return (
    <Button size="sm" className="ink" disabled={update.busy} onClick={update.install}>
      {update.busy ? "Starting…" : "Install & restart"}
    </Button>
  );
}

export function UpdateBanner({ update, hidden, onDetails }: { update: Update; hidden?: boolean; onDetails: () => void }) {
  const s = offer(update.state);
  const show = !hidden && s && (underway(s) || (!s.skipped && update.later !== s.version)) ? s : null;
  return (
    // The live region stays mounted while empty, or a screen reader misses the news.
    <div className={show ? "update-banner" : "update-quiet"}>
      <p role="status" className="update-msg">{show && message(show, false)}</p>
      {show && (
        <>
          <Progress s={show} />
          {update.error && <p role="alert" className="update-err">{update.error}</p>}
          {!underway(show) && (
            <div className="update-actions">
              <Button size="sm" onClick={onDetails}>What&rsquo;s new</Button>
              <Button size="sm" onClick={update.postpone}>Later</Button>
              <Install update={update} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function UpdateOffer({ update, s }: { update: Update; s: Offer }) {
  const later = update.later === s.version;
  return (
    <div className="update-offer">
      <p role="status" className="update-msg">{message(s, later)}</p>
      <Progress s={s} />
      {/* A text child, never HTML: the notes come from the network. */}
      {s.notes && !s.skipped && !later && (
        <div className="update-notes" role="region" aria-label={`Release notes for ${s.version}`} tabIndex={0}>
          {s.notes}
        </div>
      )}
      {!underway(s) && (
        <div className="update-actions">
          <Install update={update} />
          {!s.skipped && !later && <Button size="sm" onClick={update.postpone}>Later</Button>}
          {!s.skipped && <Button size="sm" disabled={update.busy} onClick={() => update.skip(s.version)}>Skip this version</Button>}
        </div>
      )}
    </div>
  );
}

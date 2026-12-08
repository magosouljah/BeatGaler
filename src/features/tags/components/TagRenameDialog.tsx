import ReactDOM from "react-dom";
import { Button, GlassObject, List } from "../../../design-system/components";
import { ObjectLayer } from "../../../components/ObjectLayer";


type Props = {
  rename: { oldTag: string; newTag: string; stage: "name" | "confirm" };
  busy: boolean;
  error: string | null;
  affectedCount: number;
  mp3Count: number;
  wavCount: number;
  onNewTagChange: (value: string) => void;
  onContinue: () => void;
  onBack: () => void;
  onCancel: () => void;
  onConfirm: () => void;
};

export default function TagRenameDialog({
  rename, busy, error, affectedCount, mp3Count, wavCount,
  onNewTagChange, onContinue, onBack, onCancel, onConfirm,
}: Props) {
  const normalizedOld = rename.oldTag.trim().toLowerCase();
  const normalizedNew = rename.newTag.trim().toLowerCase();

  const canContinue = Boolean(normalizedNew) && normalizedNew !== normalizedOld;

  return ReactDOM.createPortal(
    <ObjectLayer kind="rename" onClose={onCancel} dismissable={!busy}>
      <GlassObject size="small" title="Rename tag globally">
        {rename.stage === "name" ? (
          <>
            <p className="bgo-text">The original metadata order will be preserved; only the matching tag name changes.</p>
            <span className="bg-field bgo-field">
              <input autoFocus aria-label="New tag name" value={rename.newTag} onChange={event => onNewTagChange(event.target.value)}
                onKeyDown={event => { if (event.key === "Enter" && canContinue) onContinue(); }} />
            </span>
            <div className="bgo-foot">
              <Button onClick={onCancel}>Cancel</Button>
              <Button variant="primary" disabled={!canContinue} onClick={onContinue}>Continue</Button>
            </div>
          </>
        ) : (
          <>
            <List>
              <div className="bgo-block">
                <p><b>{normalizedOld}</b> → <b>{normalizedNew}</b></p>
                <p>This will rewrite metadata in:<br /> {affectedCount} beats<br /> {mp3Count} MP3 files<br /> {wavCount} WAV files</p>
              </div>
            </List>
            <p className="bgo-text" data-tone="warn">Do not close Beat Galer while it is running. A recovery journal will roll back an interrupted operation on the next start.</p>
            {error && <p className="bgo-error" role="alert">{error}</p>}
            <div className="bgo-foot">
              <Button disabled={busy} onClick={onBack}>Back</Button>
              <Button variant="confirm" disabled={busy || affectedCount === 0} onClick={onConfirm}>{busy ? "Renaming…" : "Rename everywhere"}</Button>
            </div>
          </>
        )}
      </GlassObject>
    </ObjectLayer>, document.body
  );
}

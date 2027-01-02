import { memo } from 'react';
import { BackgroundWorkDock } from './BackgroundWorkDock';

/**
 * Compatibility wrapper preserving the DelegatedTaskCards symbol: renders the
 * unified composer-docked BackgroundWorkDock in multi-task mode.
 */
export const DelegatedTaskCards = memo(function DelegatedTaskCards({
  groupJid,
  sessionId,
  personWroteAt,
}: {
  groupJid: string;
  sessionId: string;
  /** When the person last wrote in the session (`lastPersonMessageAt`). */
  personWroteAt: number;
}) {
  return (
    <BackgroundWorkDock
      groupJid={groupJid}
      sessionId={sessionId}
      workMode="multi"
      personWroteAt={personWroteAt}
    />
  );
});

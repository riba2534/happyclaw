import type { ReactNode } from 'react';
import { AlertCircle, Download } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';

/** The card a media overlay shows where the file itself would be. */
export function PreviewCard({ children }: { children: ReactNode }) {
  return (
    <div
      className="flex w-[min(90vw,24rem)] flex-col items-center gap-3 rounded-xl bg-surface-raised p-6 text-center"
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}

/** Why a file is not shown, and its download. */
export function PreviewNotice({
  icon: Icon = AlertCircle,
  fileName,
  message,
  onDownload,
}: {
  icon?: LucideIcon;
  /** Left out where the surface around it names the file. */
  fileName?: string;
  message: string;
  onDownload: () => void;
}) {
  return (
    <>
      <Icon aria-hidden="true" className="size-8 text-muted-foreground" />
      {fileName && (
        <p className="max-w-full truncate text-body font-medium text-foreground">
          {fileName}
        </p>
      )}
      <p
        className={
          fileName
            ? 'text-caption text-muted-foreground'
            : 'text-body text-foreground'
        }
      >
        {message}
      </p>
      <Button
        type="button"
        onClick={onDownload}
        className="pointer-coarse:min-h-11"
      >
        <Download aria-hidden="true" className="size-4" />
        下载原文件
      </Button>
    </>
  );
}

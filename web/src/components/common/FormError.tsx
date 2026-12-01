import { cn } from '@/lib/utils';

export interface FormErrorProps {
  /** Nothing renders while this is empty. */
  message: string | null | undefined;
  className?: string;
}

/** Why a form's last submit failed, announced as an alert. */
export function FormError({ message, className }: FormErrorProps) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className={cn(
        'rounded-lg bg-error/10 px-3 py-2 text-body text-error',
        className,
      )}
    >
      {message}
    </div>
  );
}

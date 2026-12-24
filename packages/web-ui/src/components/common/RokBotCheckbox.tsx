import React from 'react';
import { Check } from 'lucide-react';

export const RokBotCheckbox: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  testId?: string;
  ariaLabel?: string;
  className?: string;
}> = ({
  checked,
  onChange,
  disabled = false,
  id,
  testId,
  ariaLabel,
  className = '',
}) => (
  <button
    id={id}
    type="button"
    role="checkbox"
    aria-checked={checked}
    aria-label={ariaLabel}
    data-testid={testId}
    disabled={disabled}
    onClick={(e) => {
      e.stopPropagation();
      if (!disabled) onChange(!checked);
    }}
    className={`w-4 h-4 rounded-[5px] border inline-flex items-center justify-center shrink-0 transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed outline-none focus-visible:ring-2 focus-visible:ring-[var(--rok-text-primary)]/25 ${
      checked
        ? 'bg-[var(--rok-accent)] border-[var(--rok-accent)] text-[var(--rok-accent-text)]'
        : 'bg-[var(--rok-bg-card)] border-[var(--rok-border)] hover:border-[var(--rok-text-primary)]/50'
    } ${className}`}
  >
    {checked && <Check className="w-3 h-3 stroke-[2.8]" />}
  </button>
);

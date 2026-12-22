import { cn } from '@/features/shared/utils/utils';

/**
 * Shared page header enforcing identical ShramFlow typography, eyebrow pill,
 * emerald accent word, spacing, and responsive action alignment across every page.
 */
export function PageHeader({
  eyebrow,
  eyebrowIcon: EyebrowIcon,
  title,
  accent,
  description,
  descriptionIcon: DescriptionIcon,
  actions,
  className,
}) {
  return (
    <div className={cn('premium-header', className)}>
      <div className="min-w-0">
        {eyebrow && (
          <div className="page-eyebrow">
            {EyebrowIcon && <EyebrowIcon className="h-3 w-3 shrink-0" />}
            <span>{eyebrow}</span>
          </div>
        )}
        <h1 className="page-title">
          {title}
          {accent && (
            <>
              {' '}
              <span className="text-primary">{accent}</span>
            </>
          )}
        </h1>
        {description && (
          <p className="page-subtitle">
            {DescriptionIcon && <DescriptionIcon className="h-4 w-4 text-primary shrink-0" />}
            <span>{description}</span>
          </p>
        )}
      </div>
      {actions && (
        <div className="flex flex-wrap items-center gap-2 lg:gap-3 shrink-0">{actions}</div>
      )}
    </div>
  );
}

import { FloatingScroll } from './FloatingScroll';
import { TabRail, type TabRailProps } from './TabRail';
import { createContext, useCallback, useContext, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import clsx from 'clsx';

type PageFrameProps = ComponentPropsWithoutRef<'section'> & {
  as?: 'div' | 'section';
  split?: boolean;
  scrollKey?: string;
};

/** A single scroll surface by default. Split views keep independent pane scroll positions. */
export function PageFrame({ as: Root = 'div', split, scrollKey, className, onScroll, ...props }: PageFrameProps) {
  const resetScroll = useCallback((frame: HTMLElement | null) => {
    if (scrollKey !== undefined && frame) frame.scrollTop = 0;
  }, [scrollKey]);

  if (split) {
    return <Root ref={resetScroll} onScroll={onScroll} className={clsx('mp-page mp-page-split', className)} {...props} />;
  }

  return (
    <FloatingScroll
      as={Root}
      ref={resetScroll}
      onScroll={onScroll}
      className={clsx('mp-page', className)}
      {...props}
    />
  );
}

/** The way back to the page that opened this one. The shell sets it, and the header of the page shows it. */
export const PageBack = createContext<ReactNode>(null);
export const PageBanner = createContext<ReactNode>(null);

/** Optional seasonal header badge supplied by the shell for the current page. */
export const PageFestiveBadge = createContext<ReactNode>(null);

interface PageHeaderProps {
  title: string;
  /** Optional control placed before the title, such as a back button. */
  leading?: ReactNode;
  /** Page-level view navigation, rendered inline after the title on the main header line. */
  navigation?: ReactNode;
  /** Read-only status, progress, or other compact metadata. */
  context?: ReactNode;
  /** Page-level commands. Keep at most one primary action. */
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({
  title,
  leading,
  navigation,
  context,
  actions,
  className,
}: PageHeaderProps) {
  const back = useContext(PageBack);
  const banner = useContext(PageBanner);
  const festive = useContext(PageFestiveBadge);
  // Tauri stops at the nearest drag attribute. A bare attribute on a layout
  // wrapper would mask "deep" for its descendants. Buttons and tabs opt out automatically.
  return (
    <>
      <header aria-label={title} data-tauri-drag-region="deep" className={clsx('mp-page-header', className)}>
        {back && <span className="hidden md:inline-flex shrink-0">{back}</span>}
        {leading}
        <h1 className="mp-page-title">{title}</h1>
        {festive}
        {navigation && (
          <>
            <span className="mp-page-header-sep hidden sm:block" aria-hidden="true" />
            <div className="mp-page-header-nav">{navigation}</div>
          </>
        )}
        {(context || actions) && (
          <div className="mp-page-header-right">
            {context && <div className="mp-page-header-context">{context}</div>}
            {actions && <div className="mp-page-header-actions">{actions}</div>}
          </div>
        )}
      </header>
      {banner}
      {back && (
        <div className="mp-page-header-back-banner md:hidden shrink-0 h-[34px] px-3 bg-[var(--mp-accent-soft)] flex items-center">
          {back}
        </div>
      )}
    </>
  );
}

type PageToolbarProps = ComponentPropsWithoutRef<'div'> & {
  as?: 'div' | 'nav' | 'section';
};

/** Optional second-level page tools. It shares the page header gutter and wraps before crowding. */
export function PageToolbar({
  as: Root = 'div',
  className,
  ...props
}: PageToolbarProps) {
  return <Root className={clsx('mp-page-toolbar', className)} {...props} />;
}

export type PageHeaderTabsProps<T extends string> = Omit<
  TabRailProps<T>,
  'overflowMode' | 'overflowLabel' | 'className'
> & {
  /** Label for the overflow menu when every tab no longer fits in the header. */
  overflowLabel: string;
};

/**
 * Canonical tab navigation inside a page header.
 * Tabs stay visible by default; only tabs that do not fit move into the overflow menu.
 */
export function PageHeaderTabs<T extends string>({
  overflowLabel,
  ...props
}: PageHeaderTabsProps<T>) {
  return (
    <TabRail<T>
      {...props}
      overflowMode="menu"
      overflowLabel={overflowLabel}
      className="min-w-0"
    />
  );
}

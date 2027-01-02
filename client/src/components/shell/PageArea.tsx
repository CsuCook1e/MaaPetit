import { Suspense, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { WorkbenchBackPill } from '@/components/ui/HandbookUI';
import { PageBack, PageBanner, PageFestiveBadge } from '@/components/ui/PageFrame';
import { useAppStore } from '@/stores/appStore';
import { useChuxiSeason } from '@/utils/chuxiFestival';
import { ChuxiPageSurprise } from './ChuxiPageSurprise';
import { PAGES, worksHere, type Page, type PageView } from './pages';
import { useShell } from './ShellContext';

/** The page on screen and, hidden, the ones that were visited before and keep what was done in them. */
export function PageArea({ banner }: { banner?: ReactNode }) {
  const { t } = useTranslation();
  const currentPage = useAppStore((s) => s.currentPage);
  const chuxiThemeEnabled = useAppStore((s) => s.chuxiThemeEnabled);
  const inChuxiSeason = useChuxiSeason();
  const chuxi = inChuxiSeason && chuxiThemeEnabled;
  const { jump, trail, goBack, navigateRootPage } = useShell();
  const shown = worksHere(currentPage) ? currentPage : 'main';
  const [visited, setVisited] = useState<readonly PageView[]>([shown]);
  if (!visited.includes(shown)) setVisited([...visited, shown]);

  const from = trail[trail.length - 1] === shown ? trail[trail.length - 2] : undefined;
  const loading = (
    <div className="flex-1 min-h-0 flex items-center justify-center bg-bg-canvas md:bg-transparent text-text-secondary" role="status">
      {t('common.loading')}
    </div>
  );
  return (
    <PageBack value={from && <WorkbenchBackPill label={t(PAGES[from].title)} onClick={goBack} />}>
      {(Object.keys(PAGES) as PageView[]).map((page) => {
        const open = page === shown;
        const { component: Component, startsAnew }: Page = PAGES[page];
        if (!open && (startsAnew || !visited.includes(page))) return null;
        return (
          // Hidden here as well, for a page that does not look at `open`
          <div key={page} className={open ? 'contents' : 'hidden'}>
            <PageBanner value={open ? banner : null}>
              <PageFestiveBadge value={chuxi && open ? <ChuxiPageSurprise page={page} /> : null}>
                <Suspense fallback={open ? loading : null}>
                  <Component
                    open={open}
                    target={jump?.page === page ? jump.target : null}
                    jumpSeq={jump?.page === page ? jump.seq : 0}
                    onClose={() => navigateRootPage('main')}
                  />
                </Suspense>
              </PageFestiveBadge>
            </PageBanner>
          </div>
        );
      })}
    </PageBack>
  );
}

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { BookOpen, ChevronDown, ExternalLink, Globe } from 'lucide-react';
import { toast } from 'sonner';
import {
  resolveCreatureEncyclopedia,
  type EncyclopediaLink,
  type WikiLang,
} from '@/catalog/creatureEncyclopedia';
import { ButtonGroup } from '@/components/ui/ButtonGroup';
import { useDropdownPosition } from '@/components/ui/SelectDropdown';
import { useMenuNavigation } from '@/components/ui/useMenuNavigation';
import { openExternalUrl } from '@/utils/externalUrl';

export interface CreatureEncyclopediaButtonProps {
  creatureId: string;
  zhName: string;
  language: string;
}

export interface CreatureEncyclopediaQuickLinkProps {
  creatureId: string;
  displayName: string;
  zhName: string;
  language: string;
}

type Translator = (key: string, options?: Record<string, unknown>) => string;

function sourceName(link: EncyclopediaLink, t: Translator): string {
  switch (link.source) {
    case 'baidu':
      return t('handbook.encyclopedia.baidu');
    case 'kuaidong':
      return t('handbook.encyclopedia.kuaidong');
    case 'wikipedia':
      return t('handbook.encyclopedia.wikipedia');
    case 'inaturalist':
      return t('handbook.encyclopedia.inaturalist');
  }
}

function localizedWikiName(wikiLang: WikiLang | undefined, t: Translator): string {
  if (wikiLang === 'zh') return t('handbook.encyclopedia.wikipediaZh');
  if (wikiLang === 'en') return t('handbook.encyclopedia.wikipediaEn');
  if (wikiLang === 'ja') return t('handbook.encyclopedia.wikipediaJa');
  if (wikiLang) return `${t('handbook.encyclopedia.wikipedia')} (${wikiLang.toUpperCase()})`;
  return t('handbook.encyclopedia.wikipedia');
}

function primaryTooltipSourceName(
  link: EncyclopediaLink,
  language: string,
  t: Translator,
): string {
  if (link.source === 'wikipedia' && link.wikiLang) {
    const lower = language.trim().toLowerCase();
    const matchesUi = lower.startsWith(link.wikiLang);
    if (!matchesUi) return localizedWikiName(link.wikiLang, t);
  }
  return sourceName(link, t);
}

function primaryButtonLabel(link: EncyclopediaLink, t: Translator): string {
  if (link.requiresForeignNetwork) {
    if (link.source === 'wikipedia') return t('handbook.encyclopedia.wikipediaForeign');
    if (link.source === 'inaturalist') return t('handbook.encyclopedia.inaturalistForeign');
  }
  return sourceName(link, t);
}

function alternativeLabel(
  link: EncyclopediaLink,
  language: string,
  t: Translator,
): string {
  if (link.source === 'wikipedia') {
    const lower = language.trim().toLowerCase();
    if (link.wikiLang === 'zh') return t('handbook.encyclopedia.wikipediaZh');
    if (link.wikiLang && !lower.startsWith(link.wikiLang)) {
      return localizedWikiName(link.wikiLang, t);
    }
    return t('handbook.encyclopedia.wikipedia');
  }
  return sourceName(link, t);
}

function isDomesticSource(link: EncyclopediaLink): boolean {
  return link.source === 'baidu' || link.source === 'kuaidong';
}

function buildPrimaryTooltip(
  primary: EncyclopediaLink,
  zhName: string,
  language: string,
  t: Translator,
): { tooltip: string; hasMappedDomesticTitle: boolean } {
  const hasMappedDomesticTitle =
    isDomesticSource(primary) && Boolean(primary.title) && primary.title !== zhName;
  const tooltipSource = primaryTooltipSourceName(primary, language, t);
  const tooltip = hasMappedDomesticTitle
    ? t('handbook.encyclopedia.openMappedTooltip', {
        source: tooltipSource,
        title: primary.title,
      })
    : primary.requiresForeignNetwork
      ? t('handbook.encyclopedia.openForeignTooltip', { source: tooltipSource })
      : t('handbook.encyclopedia.openTooltip', { source: tooltipSource });
  return { tooltip, hasMappedDomesticTitle };
}

function openEncyclopediaUrl(url: string, t: Translator): void {
  void openExternalUrl(url).catch(() => {
    toast.error(t('handbook.encyclopedia.openFailed'));
  });
}

export function CreatureEncyclopediaQuickLink({
  creatureId,
  displayName,
  zhName,
  language,
}: CreatureEncyclopediaQuickLinkProps) {
  const { t } = useTranslation();
  const resolved = resolveCreatureEncyclopedia(creatureId, language);
  if (!resolved) return null;

  const { primary } = resolved;
  const { tooltip } = buildPrimaryTooltip(primary, zhName, language, t);

  return (
    <button
      type="button"
      data-testid="creature-encyclopedia-quick-link"
      data-creature-encyclopedia-quick={creatureId}
      data-encyclopedia-source={primary.source}
      aria-label={`${displayName} · ${tooltip}`}
      data-mp-tooltip={tooltip}
      onClick={(event) => {
        event.stopPropagation();
        openEncyclopediaUrl(primary.url, t);
      }}
      className="relative z-10 inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-text-muted transition-colors hover:bg-bg-hover hover:text-accent focus-visible:outline-2 focus-visible:outline-accent"
    >
      <ExternalLink size={12} aria-hidden="true" />
    </button>
  );
}

export function CreatureEncyclopediaButton({
  creatureId,
  zhName,
  language,
}: CreatureEncyclopediaButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  useEffect(() => {
    setOpen(false);
  }, [creatureId, language]);

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  const resolved = resolveCreatureEncyclopedia(creatureId, language);
  const hasActions = (resolved?.alternatives.length ?? 0) > 0;

  const { position, hasWallpaper, portalZClass, portalDialog } = useDropdownPosition({
    open,
    triggerRef: toggleRef,
    menuRef: popoverRef,
    onClose: close,
    minWidth: 240,
    maxMenuHeight: 320,
    preferredHeight: 180,
    align: 'end',
  });

  const handleMenuKeyDown = useMenuNavigation(
    open && hasActions && !!position,
    popoverRef,
    toggleRef,
    close,
  );

  if (!resolved) return null;

  const { primary, alternatives, scientificName } = resolved;
  const isDomesticPrimary = isDomesticSource(primary);
  const { tooltip: primaryTooltip, hasMappedDomesticTitle } = buildPrimaryTooltip(
    primary,
    zhName,
    language,
    t,
  );
  const hasPopover = hasActions || Boolean(scientificName) || hasMappedDomesticTitle;

  const openLink = (url: string) => {
    setOpen(false);
    openEncyclopediaUrl(url, t);
  };

  const primaryButton = (
    <button
      type="button"
      data-testid="creature-encyclopedia-primary"
      data-encyclopedia-source={primary.source}
      data-mp-tooltip={primaryTooltip}
      onClick={() => openLink(primary.url)}
      className="mp-btn mp-btn-sm"
    >
      {isDomesticPrimary ? <BookOpen size={13} /> : <Globe size={13} />}
      <span>{primaryButtonLabel(primary, t)}</span>
      <ExternalLink size={12} className="opacity-65" />
    </button>
  );

  if (!hasPopover) return primaryButton;

  const portalTarget = portalDialog ?? (typeof document !== 'undefined' ? document.body : null);

  return (
    <>
      <ButtonGroup ariaLabel={t('handbook.encyclopedia.groupLabel')}>
        {primaryButton}
        <button
          ref={toggleRef}
          type="button"
          data-testid="creature-encyclopedia-menu-toggle"
          aria-label={t('handbook.encyclopedia.moreOptions')}
          aria-haspopup={hasActions ? 'menu' : undefined}
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          data-mp-tooltip={open ? undefined : t('handbook.encyclopedia.moreOptions')}
          onClick={() => setOpen((current) => !current)}
          className="mp-btn mp-btn-sm px-2"
        >
          <ChevronDown
            size={13}
            className={clsx('transition-transform duration-150', open && 'rotate-180')}
          />
        </button>
      </ButtonGroup>

      {open &&
        position &&
        portalTarget &&
        createPortal(
          (() => {
            const content = (
              <div
                ref={popoverRef}
                id={popoverId}
                role={hasActions ? 'menu' : 'region'}
                tabIndex={-1}
                data-testid="creature-encyclopedia-menu"
                data-mp-select-menu="true"
                aria-label={t('handbook.encyclopedia.groupLabel')}
                onKeyDown={hasActions ? handleMenuKeyDown : undefined}
                style={{
                  position: 'fixed',
                  top: position.top,
                  bottom: position.bottom,
                  left: position.left,
                  width: position.width,
                  maxWidth: 'calc(100vw - 16px)',
                  maxHeight: position.maxHeight,
                  transformOrigin: position.bottom != null ? 'bottom' : 'top',
                }}
                className={clsx(
                  'mxu-overlay-surface overflow-y-auto rounded-panel border border-border-strong bg-bg-elevated p-1.5 shadow-[var(--mp-shadow-popover)]',
                  portalZClass,
                )}
              >
                {(scientificName || hasMappedDomesticTitle) && (
                  <div
                    className={clsx(
                      'px-2.5 py-1.5',
                      hasActions && 'mb-1 border-b border-border pb-2',
                    )}
                  >
                    {scientificName && (
                      <div className="text-xs text-text-secondary">
                        <span className="text-text-muted">
                          {t('handbook.encyclopedia.scientificName')}
                        </span>
                        <div className="mt-0.5 break-words font-medium italic text-text-primary">
                          {scientificName}
                        </div>
                      </div>
                    )}
                    {hasMappedDomesticTitle && (
                      <p className="mt-1 break-words text-xs text-text-muted">
                        {t('handbook.encyclopedia.mappedEntry', { title: primary.title })}
                      </p>
                    )}
                  </div>
                )}

                {hasActions && (
                  <div>
                    <div className="px-2.5 pt-1 pb-1 text-caption font-medium text-text-muted">
                      {t(
                        isDomesticPrimary
                          ? 'handbook.encyclopedia.foreignAlternatives'
                          : 'handbook.encyclopedia.otherSources',
                      )}
                    </div>
                    {alternatives.map((link) => (
                      <button
                        key={link.id}
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        data-encyclopedia-alt={link.id}
                        onClick={() => {
                          openLink(link.url);
                          toggleRef.current?.focus();
                        }}
                        className="flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-reading text-text-primary transition-colors hover:bg-bg-hover"
                      >
                        <Globe size={13} className="shrink-0 text-text-secondary" />
                        <span className="min-w-0 flex-1 truncate">
                          {alternativeLabel(link, language, t)}
                        </span>
                        <ExternalLink size={12} className="shrink-0 text-text-muted" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
            return hasWallpaper ? <div className="has-background-image">{content}</div> : content;
          })(),
          portalTarget,
        )}
    </>
  );
}

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { BookOpen, ChevronDown, ExternalLink, Globe } from 'lucide-react';
import {
  resolveCreatureEncyclopedia,
  type EncyclopediaLink,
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

function sourceName(link: EncyclopediaLink, t: (key: string) => string): string {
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

function primaryButtonLabel(link: EncyclopediaLink, t: (key: string) => string): string {
  if (link.requiresForeignNetwork) {
    if (link.source === 'wikipedia') return t('handbook.encyclopedia.wikipediaForeign');
    if (link.source === 'inaturalist') return t('handbook.encyclopedia.inaturalistForeign');
  }
  return sourceName(link, t);
}

function alternativeLabel(
  link: EncyclopediaLink,
  language: string,
  t: (key: string) => string,
): string {
  if (link.source === 'wikipedia') {
    const lower = language.toLowerCase();
    if (link.wikiLang === 'zh') return t('handbook.encyclopedia.wikipediaZh');
    if (link.wikiLang === 'en' && !lower.startsWith('en')) {
      return t('handbook.encyclopedia.wikipediaEn');
    }
    if (link.wikiLang && !lower.startsWith(link.wikiLang)) {
      return `${t('handbook.encyclopedia.wikipedia')} (${link.wikiLang.toUpperCase()})`;
    }
    return t('handbook.encyclopedia.wikipedia');
  }
  return sourceName(link, t);
}

export function CreatureEncyclopediaButton({
  creatureId,
  zhName,
  language,
}: CreatureEncyclopediaButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    setOpen(false);
  }, [creatureId, language]);

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  const { position, hasWallpaper, portalZClass, portalDialog } = useDropdownPosition({
    open,
    triggerRef: toggleRef,
    menuRef,
    onClose: close,
    minWidth: 224,
    maxMenuHeight: 320,
    preferredHeight: 180,
    align: 'end',
  });

  const handleMenuKeyDown = useMenuNavigation(open && !!position, menuRef, toggleRef, close);

  const resolved = resolveCreatureEncyclopedia(creatureId, language);
  if (!resolved) return null;

  const { primary, alternatives, scientificName } = resolved;
  const isDomesticPrimary = primary.source === 'baidu' || primary.source === 'kuaidong';
  const hasMappedDomesticTitle =
    isDomesticPrimary && Boolean(primary.title) && primary.title !== zhName;
  const hasMenu = alternatives.length > 0 || Boolean(scientificName) || hasMappedDomesticTitle;

  const primarySourceName = sourceName(primary, t);
  const primaryTooltip = hasMappedDomesticTitle
    ? t('handbook.encyclopedia.openMappedTooltip', {
        source: primarySourceName,
        title: primary.title,
      })
    : primary.requiresForeignNetwork
      ? t('handbook.encyclopedia.openForeignTooltip', { source: primarySourceName })
      : t('handbook.encyclopedia.openTooltip', { source: primarySourceName });

  const openLink = (url: string) => {
    setOpen(false);
    void openExternalUrl(url).catch(() => {});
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

  if (!hasMenu) return primaryButton;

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
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          data-mp-tooltip={t('handbook.encyclopedia.moreOptions')}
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
                ref={menuRef}
                id={menuId}
                role="menu"
                tabIndex={-1}
                data-testid="creature-encyclopedia-menu"
                data-mp-select-menu="true"
                aria-label={t('handbook.encyclopedia.groupLabel')}
                onKeyDown={handleMenuKeyDown}
                style={{
                  position: 'fixed',
                  top: position.top,
                  bottom: position.bottom,
                  left: position.left,
                  minWidth: position.width,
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
                      alternatives.length > 0 && 'mb-1 border-b border-border pb-2',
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
                      <p className="mt-1 text-xs text-text-muted">
                        {t('handbook.encyclopedia.mappedEntry', { title: primary.title })}
                      </p>
                    )}
                  </div>
                )}

                {alternatives.length > 0 && (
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

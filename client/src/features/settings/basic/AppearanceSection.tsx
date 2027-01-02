import { useSettingMatch } from '@/features/settings/settingFilter';
import clsx from 'clsx';
import { WallpaperPad } from './WallpaperPad';
import { useChuxiSeason } from '@/utils/chuxiFestival';
import { useWinterSnowSeason } from '@/utils/winterSnow';
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { getAccentInfoList, type AccentColor, type CustomAccent } from '@/themes';
import { UiScaleControl } from './UiScaleControl';
import { AccentOrbGrid } from './AccentOrbGrid';
import { ThemeModePicker } from './ThemeModePicker';
import { isTauri } from '@/utils/windowUtils';
import { getApiBase } from '@/utils/hostClient';
import { SwitchButton } from '@/components/ui/FormControls';
import { HelpTip } from '@/components/ui/HelpTip';
import { useSystemAppearance } from '@/utils/nativeAppearance';

interface AppearanceSectionProps {
  onOpenCreateAccentModal: () => void;
  onOpenEditAccentModal: (accent: CustomAccent) => void;
  onDeleteAccent: (id: string) => void;
}

export function AppearanceSection({
  onOpenCreateAccentModal,
  onOpenEditAccentModal,
  onDeleteAccent,
}: AppearanceSectionProps) {
  const show = useSettingMatch();
  const { t } = useTranslation();
  const {
    theme,
    setTheme,
    accentColor,
    setAccentColor,
    customAccents,
    reorderCustomAccents,
    language,
    backgroundImage,
    setBackgroundImage,
    winterSnowEnabled,
    setWinterSnowEnabled,
    chuxiThemeEnabled,
    setChuxiThemeEnabled,
    interfaceMotionEnabled,
    setInterfaceMotionEnabled,
    creatureRadiantEffects,
    changeSetting,
  } = useAppStore(
    useShallow((state) => ({
      theme: state.theme,
      setTheme: state.setTheme,
      accentColor: state.accentColor,
      setAccentColor: state.setAccentColor,
      customAccents: state.customAccents,
      reorderCustomAccents: state.reorderCustomAccents,
      language: state.language,
      backgroundImage: state.backgroundImage,
      setBackgroundImage: state.setBackgroundImage,
      winterSnowEnabled: state.winterSnowEnabled,
      setWinterSnowEnabled: state.setWinterSnowEnabled,
      chuxiThemeEnabled: state.chuxiThemeEnabled,
      setChuxiThemeEnabled: state.setChuxiThemeEnabled,
      interfaceMotionEnabled: state.interfaceMotionEnabled,
      setInterfaceMotionEnabled: state.setInterfaceMotionEnabled,
      creatureRadiantEffects: state.creatureRadiantEffects,
      changeSetting: state.changeSetting,
    })),
  );

  // 获取强调色列表（包含自定义强调色）
  const inSeason = useWinterSnowSeason();
  const inChuxiSeason = useChuxiSeason();

  /**
   * What the OS reports, independent of the theme the user picked. The system orb previews
   * this — not the theme currently in effect — because that is what "follow the system"
   * will actually show. Subscribed rather than read once, so the preview follows the OS
   * while the dialog is open.
   *
   * `systemAppearance()` rather than `matchMedia`: once the window appearance is forced to
   * a concrete mode, the WebView reports that mode as the preferred colour scheme, so the
   * raw media query would preview the forced appearance instead of the user's system.
   */
  const osAppearance = useSystemAppearance();
  /** The appearance currently in effect; the accent orbs are painted with it. */
  const resolvedMode = theme === 'system' ? osAppearance : theme;
  const accentColors = useMemo(
    () => getAccentInfoList(language, customAccents, resolvedMode, {
      includeSeasonal: inChuxiSeason,
    }),
    [language, customAccents, resolvedMode, inChuxiSeason],
  );

  /**
   * Every accent is visible at once. The orb grid replaced a dropdown because a menu hid
   * the colours behind a click, which is the one thing a colour picker must not do.
   */
  const chooseAccent = (name: string) => {
    setAccentColor(name as AccentColor);
  };

  const accentGrid = (
    <AccentOrbGrid
      accents={accentColors}
      customAccents={customAccents}
      selected={accentColor}
      mode={resolvedMode}
      onSelect={chooseAccent}
      onAdd={onOpenCreateAccentModal}
      onEdit={onOpenEditAccentModal}
      onDelete={onDeleteAccent}
      onReorder={reorderCustomAccents}
    />
  );

  const importSequence = useRef(0);
  const chooseBackground = async () => {
    if (!isTauri()) {
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = 'image/png,image/jpeg,image/webp';
      picker.onchange = async () => {
        const file = picker.files?.[0];
        if (!file) return;
        const sequence = ++importSequence.current;
        try {
          const response = await fetch(`${getApiBase()}/background-image`, {
            method: 'POST',
            body: file,
          });
          if (!response.ok) throw new Error(String(response.status));
          const name = await response.json();
          if (sequence === importSequence.current) setBackgroundImage(name);
        } catch (error) {
          if (sequence !== importSequence.current) return;
          window.alert(t('settings.backgroundImage') + ' · ' + String(error));
        }
      };
      picker.click();
      return;
    }
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const file = await open({
        multiple: false,
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      });
      const path = Array.isArray(file) ? file[0] : file;
      if (path) {
        const sequence = ++importSequence.current;
        const { invoke } = await import('@tauri-apps/api/core');
        const name = await invoke<string>('import_background', { path });
        if (sequence === importSequence.current) setBackgroundImage(name);
      }
    } catch (err) {
      console.error('Failed to select background image:', err);
    }
  };

  return (
    <section id="section-appearance" className="space-y-4">
      <h2
        className={clsx(
          'text-title font-bold text-text-primary',
          isTauri() && '[@media(max-height:360px)]:sr-only',
        )}
      >
        {t('settings.nav.appearance')}
      </h2>

      {/*
        Theme and accent colour sit together because they are both appearance choices. The
        card carries no padding of its own — `mp-set-row` already supplies its own inline
        padding, and adding more here would inset these rows relative to the rest of the
        settings page.

        The accent row has no label of its own: the orb grid follows the theme row directly,
        so the two read as one block instead of a heading followed by a detached list.
      */}
      <div hidden={!show('settings.theme', 'settings.accentColor') && (!inChuxiSeason || !show('settings.chuxiTheme'))} className="mp-card">
        <div hidden={!inChuxiSeason || !show('settings.chuxiTheme')} className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">{t('settings.chuxiTheme')}</div>
            <div className="text-xs text-text-muted">{t('settings.chuxiThemeHint')}</div>
          </div>
          <SwitchButton value={chuxiThemeEnabled} onChange={setChuxiThemeEnabled} ariaLabel={t('settings.chuxiTheme')} />
        </div>
        <div hidden={!show('settings.theme')} className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">{t('settings.theme')}</div>
          </div>
          <div className="mp-set-row-right">
            <ThemeModePicker
              value={theme}
              systemAppearance={osAppearance}
              onChange={setTheme}
            />
          </div>
        </div>
        {/* Every accent is on screen; nothing is hidden behind a trigger. */}
        <div hidden={!show('settings.accentColor')} className="mp-accent-panel">
          {accentGrid}
        </div>
      </div>

      {isTauri() && show('settings.uiScale') && <UiScaleControl />}
      {show('settings.backgroundImage') && <WallpaperPad
        key={backgroundImage}
        accents={accentColors}
        hasImage={!!backgroundImage}
        onChoose={chooseBackground}
        onRemove={() => {
          importSequence.current++;
          setBackgroundImage(undefined);
        }}
      />}
      <div hidden={(!inSeason || !show('settings.winterSnow')) && !show('settings.interfaceMotionEnabled', 'settings.creatureRadiantEffects')} className="mp-card">
        <div hidden={!inSeason || !show('settings.winterSnow')} className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">{t('settings.winterSnow')}</div>
            <div className="text-xs text-text-muted">{t('settings.winterSnowHint')}</div>
          </div>
          <SwitchButton value={winterSnowEnabled} onChange={setWinterSnowEnabled} ariaLabel={t('settings.winterSnow')} />
        </div>
        <div hidden={!show('settings.interfaceMotionEnabled')} className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.interfaceMotionEnabled')}</span>
              <HelpTip alwaysVisible content={t('settings.interfaceMotionEnabledHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={interfaceMotionEnabled}
              onChange={setInterfaceMotionEnabled}
              ariaLabel={t('settings.interfaceMotionEnabled')}
            />
          </div>
        </div>
        <div hidden={!show('settings.creatureRadiantEffects')} className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">{t('settings.creatureRadiantEffects')}</div>
            <div className="text-xs text-text-muted">{t('settings.creatureRadiantEffectsHint')}</div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={creatureRadiantEffects}
              onChange={value => changeSetting('creatureRadiantEffects', value)}
              ariaLabel={t('settings.creatureRadiantEffects')}
            />
          </div>
        </div>
      </div>
    </section>
  );
}

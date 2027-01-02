import { DateTimePicker } from '@/components/ui/DateTimePicker';
import { SwitchTrack } from '@/components/ui/SwitchTrack';
/**
 * 通用表单控件组件
 * 可在 ActionItem、OptionEditor 等处复用
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink, FolderOpen } from 'lucide-react';
import { toast } from 'sonner';
import { openScreenshotFolder, resolveScreenshotFolder } from '@/utils/screenshotFolder';
import clsx from 'clsx';
import { open } from '@tauri-apps/plugin-dialog';
import { isTauri } from '@tauri-apps/api/core';
import { normalizeHex } from '@/utils/color';

interface BaseFieldProps {
  label: string;
  hint?: string;
  disabled?: boolean;
}

// ============ SwitchButton 开关按钮（纯按钮，无标签） ============

interface SwitchButtonProps {
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  tabIndex?: number;
  ariaLabel?: string;
}

export function SwitchButton({ value, onChange, disabled, tabIndex, ariaLabel }: SwitchButtonProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      aria-label={ariaLabel}
      onClick={() => !disabled && onChange(!value)}
      disabled={disabled}
      tabIndex={tabIndex}
      className={clsx(
        'inline-flex shrink-0 items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
        disabled && 'cursor-not-allowed opacity-60',
      )}
    >
      <SwitchTrack checked={value} />
    </button>
  );
}

// ============ SwitchField 开关字段（带标签和提示） ============

interface SwitchFieldProps extends BaseFieldProps {
  value: boolean;
  onChange: (value: boolean) => void;
}

export function SwitchField({ label, hint, value, onChange, disabled }: SwitchFieldProps) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <label className="text-xs text-text-secondary">{label}</label>
        <SwitchButton ariaLabel={label} value={value} onChange={onChange} disabled={disabled} />
      </div>
      {hint && <p className="text-xs text-text-muted">{hint}</p>}
    </div>
  );
}

// ============ TextInput 文本输入框（纯输入框，无标签） ============

interface TextInputProps {
  ariaLabel?: string;
  describedBy?: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: (e: React.FocusEvent<HTMLInputElement>) => void;
  placeholder?: string;
  disabled?: boolean;
  hasError?: boolean;
  className?: string;
  type?: 'text' | 'number' | 'password';
  sensitive?: boolean;
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode'];
  step?: number;
  integerOnly?: boolean;
}

interface HotkeyInputProps extends Pick<TextInputProps, 'ariaLabel' | 'describedBy' | 'hasError'> {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

interface BuildHotkeyComboOptions {
  /** 保留 Meta（Command/Windows）语义；默认仍归一为 Ctrl，以兼容应用全局快捷键。 */
  preserveMeta?: boolean;
  /** 将 KeyboardEvent.key 规范化为流水线热键表使用的键名。 */
  normalizePipelineKey?: boolean;
}

const PIPELINE_HOTKEY_KEY_NAMES: Record<string, string> = {
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Escape: 'Esc',
  ' ': 'Space',
  Spacebar: 'Space',
};

export function TextInput({
  ariaLabel,
  describedBy,
  value,
  onChange,
  onBlur,
  placeholder,
  disabled,
  hasError,
  className,
  type = 'text',
  sensitive = type === 'password',
  inputMode,
  step,
  integerOnly,
}: TextInputProps) {
  return (
    <input
      type={type}
      aria-label={ariaLabel}
      aria-describedby={describedBy}
      aria-invalid={hasError || undefined}
      autoComplete={sensitive ? 'off' : undefined}
      spellCheck={sensitive ? false : undefined}
      value={value}
      onBlur={onBlur}
      onChange={(e) => {
        if (!integerOnly) {
          onChange(e.target.value);
          return;
        }
        const raw = e.target.value;
        if (raw === '' || raw === '-') {
          onChange(raw);
          return;
        }
        const cleaned = raw.replace(/[^\d-]/g, '');
        const hasLeadingMinus = cleaned.startsWith('-');
        const normalized = `${hasLeadingMinus ? '-' : ''}${cleaned.replace(/-/g, '')}`;
        onChange(normalized);
      }}
      placeholder={placeholder}
      disabled={disabled}
      inputMode={inputMode}
      step={step}
      className={clsx('mp-input', hasError && 'border-error', className)}
    />
  );
}

// ============ TextField 文本字段（带标签和提示） ============

interface TextFieldProps extends BaseFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}

export function TextField({ label, hint, value, onChange, placeholder, disabled }: TextFieldProps) {
  return (
    <div className="space-y-1">
      <label className="text-xs text-text-secondary">{label}</label>
      <TextInput
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        disabled={disabled}
        className="w-full"
      />
      {hint && <p className="text-xs text-text-muted">{hint}</p>}
    </div>
  );
}

// ============ NumberInput 数字输入框（纯输入框，无标签） ============

interface NumberInputProps {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  className?: string;
}

export function NumberInput({
  value,
  onChange,
  min = 0,
  max,
  step = 1,
  disabled,
  className,
}: NumberInputProps) {
  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => {
        const v = parseFloat(e.target.value);
        let result = isNaN(v) ? min : Math.max(min, v);
        if (max !== undefined) result = Math.min(max, result);
        onChange(result);
      }}
      disabled={disabled}
      className={clsx('mp-input w-24', className)}
    />
  );
}

// ============ NumberField 数字字段（带标签和提示） ============

interface NumberFieldProps extends BaseFieldProps {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
}

export function NumberField({
  label,
  hint,
  value,
  onChange,
  min = 0,
  max,
  step = 1,
  suffix,
  disabled,
}: NumberFieldProps) {
  return (
    <div className="space-y-1">
      <label className="text-xs text-text-secondary">{label}</label>
      <div className="flex items-center gap-2">
        <NumberInput
          value={value}
          onChange={onChange}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
        />
        {suffix && <span className="text-xs text-text-muted">{suffix}</span>}
      </div>
      {hint && <p className="text-xs text-text-muted">{hint}</p>}
    </div>
  );
}

// ============ TimeInput 时间选择器（HH:MM 格式，无标签） ============

interface TimeInputProps extends Pick<TextInputProps, 'ariaLabel' | 'describedBy' | 'hasError'> {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * 从键盘事件生成统一的快捷键组合字符串（如 "Ctrl+Shift+A"）。
 * 纯修饰键（Ctrl/Shift/Alt/Meta）单独按下时返回 null。
 * 默认将 Meta 归一为 Ctrl，保持应用全局快捷键的 CommandOrControl 兼容语义；
 * 流水线热键可保留 Command/Windows 键语义，并将浏览器键名规范化为协议映射表键名。
 */
export function buildHotkeyCombo(
  e: React.KeyboardEvent,
  { preserveMeta = false, normalizePipelineKey = false }: BuildHotkeyComboOptions = {},
): string | null {
  const parts: string[] = [];
  if (e.ctrlKey || (e.metaKey && !preserveMeta)) parts.push('Ctrl');
  if (e.metaKey && preserveMeta) parts.push('Meta');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');

  let key = e.key as string;
  if (key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta') {
    return null;
  }
  if (normalizePipelineKey) {
    key = PIPELINE_HOTKEY_KEY_NAMES[key] ?? key;
  }
  if (/^f\d+$/i.test(key) || key.length === 1) {
    key = key.toUpperCase();
  }

  parts.push(key);
  return parts.join('+');
}

export function HotkeyInput({
  ariaLabel,
  describedBy,
  hasError,
  value,
  onChange,
  placeholder,
  disabled,
  className,
}: HotkeyInputProps) {
  const { t } = useTranslation();
  const [capturing, setCapturing] = useState(false);

  return (
    <input
      type="text"
      aria-label={ariaLabel}
      aria-describedby={describedBy}
      aria-invalid={hasError || undefined}
      readOnly
      value={value}
      placeholder={
        capturing
          ? t('optionEditor.hotkeyCapturing')
          : placeholder || t('optionEditor.hotkeyPlaceholder')
      }
      disabled={disabled}
      onFocus={() => !disabled && setCapturing(true)}
      onBlur={() => setCapturing(false)}
      onKeyDown={(e) => {
        if (disabled) return;
        e.preventDefault();
        const combo = buildHotkeyCombo(e, {
          preserveMeta: true,
          normalizePipelineKey: true,
        });
        if (!combo) return;
        onChange(combo);
      }}
      className={clsx('mp-input enabled:cursor-pointer', hasError && 'border-error', className)}
    />
  );
}

// ============ ColorInput 颜色代码输入框（旁边的色块显示认出的颜色） ============

/**
 * 颜色代码：`#RRGGBB` 或 `#RGB`（`#` 可省）。色块显示认出的颜色；还没填时按占位里的颜色，
 * 认不出时是空心的虚线框（格式错误由选项自己的校验提示）。
 */
export function ColorInput({ value, placeholder, className, ...props }: TextInputProps) {
  const color = normalizeHex(value.trim() ? value : placeholder ?? '');
  return (
    <div className={clsx('flex min-w-0 items-center gap-2', className)}>
      <span
        aria-hidden
        data-color-swatch={color ?? 'none'}
        className={clsx(
          'h-7 w-7 shrink-0 rounded-md border',
          color ? 'border-border-strong' : 'border-dashed border-border',
        )}
        style={color ? { backgroundColor: color } : undefined}
      />
      <TextInput {...props} value={value} placeholder={placeholder} className="min-w-0 flex-1" />
    </div>
  );
}

export function TimeInput({ ariaLabel, ...props }: TimeInputProps) {
  return <DateTimePicker {...props} label={ariaLabel} />;
}

// ============ FileInput 文件路径输入框（纯输入框+浏览按钮，无标签） ============

interface FileInputProps extends Pick<TextInputProps, 'ariaLabel' | 'describedBy' | 'hasError'> {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  filters?: { name: string; extensions: string[] }[];
  browseTitle?: string;
  directory?: boolean;
  defaultDirectory?: string;
  directorySlot?: string;
  className?: string;
}

const MAX_DIRECTORY_SLOT_LEN = 96;

/** Sanitize and bound a directory authorization slot key to match host `ipc_guard` rules (<=96 ASCII chars). */
export function normalizeDirectorySlot(raw: string): string {
  const sanitized = raw
    .trim()
    .replace(/[^a-zA-Z0-9._:-]+/g, '_')
    .replace(/_+/g, '_');
  const base = sanitized || 'folder:general';
  if (base.length <= MAX_DIRECTORY_SLOT_LEN) {
    return base;
  }
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const suffix = `:${hash.toString(16).padStart(8, '0')}`;
  return base.slice(0, MAX_DIRECTORY_SLOT_LEN - suffix.length) + suffix;
}

const defaultFileFilters = [
  { name: 'Executable', extensions: ['exe', 'bat', 'cmd', 'ps1', 'sh'] },
  { name: 'All Files', extensions: ['*'] },
];

function formatPickerError(err: unknown, fallback: string): string {
  const raw =
    typeof err === 'string'
      ? err
      : err instanceof Error
        ? err.message
        : err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
          ? err.message
          : '';
  const trimmed = raw.trim();
  return trimmed || fallback;
}

export function FileInput({
  ariaLabel,
  describedBy,
  hasError,
  value,
  onChange,
  placeholder,
  disabled,
  filters = defaultFileFilters,
  browseTitle,
  directory = false,
  defaultDirectory,
  directorySlot,
  className,
}: FileInputProps) {
  const { t } = useTranslation();
  const [opening, setOpening] = useState(false);

  const folderSlot = directorySlot
    ? normalizeDirectorySlot(directorySlot)
    : defaultDirectory
      ? normalizeDirectorySlot(`screenshot:${defaultDirectory.replace(/[^a-zA-Z0-9._:-]+/g, ':')}`)
      : 'folder:general';

  const authorizedSlotRef = useRef(folderSlot);
  const authorizedValueRef = useRef(value.trim());
  const browseBtnRef = useRef<HTMLButtonElement>(null);
  const skipNextBlurRevokeRef = useRef(false);
  useEffect(() => {
    if (authorizedSlotRef.current !== folderSlot) {
      authorizedSlotRef.current = folderSlot;
      authorizedValueRef.current = value.trim();
    }
  }, [folderSlot, value]);

  const revokeFolderSlot = () => {
    if (!isTauri() || !directory || !authorizedValueRef.current) return;
    const slotToRevoke = folderSlot;
    const previousValue = authorizedValueRef.current;
    authorizedValueRef.current = '';
    void import('@/services/photoAlbumService')
      .then(({ revokeAlbumDirectory }) => revokeAlbumDirectory({ slot: slotToRevoke }))
      .catch((err) => {
        if (authorizedSlotRef.current === slotToRevoke && !authorizedValueRef.current) {
          authorizedValueRef.current = previousValue;
        }
        console.error('Failed to revoke directory authorization:', err);
      });
  };

  const handleTextChange = (nextVal: string) => {
    skipNextBlurRevokeRef.current = false;
    onChange(nextVal);
    // Revoke immediately when cleared to empty; defer non-empty manual edits until blur
    // so keystrokes while typing a subfolder path do not prematurely forbid the old directory.
    if (nextVal.trim() === '' && authorizedValueRef.current) {
      revokeFolderSlot();
    }
  };

  const handleTextBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const movingToBrowse =
      skipNextBlurRevokeRef.current ||
      (browseBtnRef.current !== null && e.relatedTarget === browseBtnRef.current);
    skipNextBlurRevokeRef.current = false;
    if (movingToBrowse) return;
    if (authorizedValueRef.current && value.trim() !== authorizedValueRef.current) {
      revokeFolderSlot();
    }
  };

  const handleOpen = async () => {
    if (!isTauri() || opening || !directory || !defaultDirectory) return;
    setOpening(true);
    try {
      const { flushSaveConfigAsync } = await import('@/stores/appStore');
      await flushSaveConfigAsync();
      const target = await resolveScreenshotFolder(value, defaultDirectory);
      const { checkDirectoryAuthorization, pickAlbumDirectory } = await import(
        '@/services/photoAlbumService'
      );
      const auth = await checkDirectoryAuthorization(target, 'read_write');
      if (!auth.authorized) {
        const picked = await pickAlbumDirectory(
          browseTitle || t('photoAlbum.reauthorizeFolderTitle'),
          target,
          folderSlot,
        );
        if (!picked) {
          toast.info(t('photoAlbum.folderNeedsReauth'));
          return;
        }
        authorizedSlotRef.current = folderSlot;
        authorizedValueRef.current = picked.trim();
        onChange(picked);
        await flushSaveConfigAsync();
        await openScreenshotFolder(picked, defaultDirectory);
        return;
      }
      await openScreenshotFolder(value, defaultDirectory);
    } catch (err) {
      console.error('Failed to open screenshot directory:', err);
      toast.error(formatPickerError(err, t('silentUpdate.openPathFailed')));
    } finally {
      setOpening(false);
    }
  };

  const handleBrowse = async () => {
    skipNextBlurRevokeRef.current = false;
    if (!isTauri() || disabled) return;

    try {
      if (directory) {
        const { pickAlbumDirectory } = await import('@/services/photoAlbumService');
        const hint = value.trim()
          ? await resolveScreenshotFolder(value, defaultDirectory || '').catch(() => value.trim())
          : (defaultDirectory
              ? await resolveScreenshotFolder('', defaultDirectory).catch(() => undefined)
              : undefined);
        const selected = await pickAlbumDirectory(
          browseTitle || t('action.browse'),
          hint,
          folderSlot,
        );
        if (selected) {
          authorizedSlotRef.current = folderSlot;
          authorizedValueRef.current = selected.trim();
          onChange(selected);
        } else if (authorizedValueRef.current && value.trim() !== authorizedValueRef.current) {
          revokeFolderSlot();
        }
        return;
      }
      const selected = await open({
        multiple: false,
        directory: false,
        filters,
      });

      if (selected && typeof selected === 'string') {
        onChange(selected);
      }
    } catch (err) {
      console.error('Failed to open file dialog:', err);
      toast.error(formatPickerError(err, t('silentUpdate.openPathFailed')));
    }
  };

  return (
    <div className={clsx('flex min-w-0 gap-2', className)}>
      <TextInput
        ariaLabel={ariaLabel}
        describedBy={describedBy}
        hasError={hasError}
        value={value}
        onChange={handleTextChange}
        onBlur={handleTextBlur}
        placeholder={placeholder}
        disabled={disabled}
        className="min-w-0 flex-1"
      />
      {isTauri() && (
        <button
          ref={browseBtnRef}
          type="button"
          onMouseDown={() => {
            if (directory && authorizedValueRef.current && value.trim() !== authorizedValueRef.current) {
              skipNextBlurRevokeRef.current = true;
            }
          }}
          onClick={handleBrowse}
          disabled={disabled}
          className="mp-btn mp-btn-square shrink-0"
          data-mp-tooltip={browseTitle || t('action.browse')}
          aria-label={browseTitle || t('action.browse')}
        >
          <FolderOpen className="w-4 h-4" />
        </button>
      )}
      {isTauri() && directory && defaultDirectory && (
        <button
          type="button"
          onClick={handleOpen}
          disabled={opening}
          data-mp-tooltip={t('silentUpdate.openDirectory')}
          aria-label={t('silentUpdate.openDirectory')}
          className="mp-btn shrink-0 px-2.5"
        >
          <ExternalLink className="h-4 w-4" aria-hidden="true" />
          <span className="hidden lg:inline">{t('silentUpdate.openDirectory')}</span>
        </button>
      )}
    </div>
  );
}

// ============ FileField 文件字段（带标签和提示） ============

interface FileFieldProps extends BaseFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  filters?: { name: string; extensions: string[] }[];
}

export function FileField({
  label,
  hint,
  value,
  onChange,
  placeholder,
  filters,
  disabled,
}: FileFieldProps) {
  return (
    <div className="space-y-1">
      <label className="text-xs text-text-secondary">{label}</label>
      <FileInput
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        filters={filters}
        disabled={disabled}
      />
      {hint && <p className="text-xs text-text-muted">{hint}</p>}
    </div>
  );
}

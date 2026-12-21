import { Slider } from '@/components/ui/Slider';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowDown, ArrowLeft, ArrowUp, Check, CirclePlay, Copy, FileInput, FileOutput, FolderOpen, Footprints, Gift, ListPlus, Loader2, Maximize, Minus, MousePointer2, Plus, Redo2, Route, Square, Trash2, Undo2, X } from 'lucide-react';
import clsx from 'clsx';
import { toast } from 'sonner';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { invoke } from '@tauri-apps/api/core';
import i18n from '@/i18n';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { primaryButton, secondaryButton } from '@/components/ui/FeaturePage';
import { Segmented } from '@/components/ui/Segmented';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { SwitchTrack } from '@/components/ui/SwitchTrack';
import { SKETCH_CHESTS } from '@/services/scoring/wardrobeBrowserData';
import {
  ACTIONS, MACROS, ROUTE_KEYS, actionHint, actionLabel, actionMeta, macroLabel, newRoute, newRouteId, parseRouteFile, pointsFromRecording,
  routeIssues, routeKeyLabel, routeLength, withAction, type Checkpoint, type RouteDocument, type RoutePoint,
} from '@/services/routeDocument';
import {
  deleteUserRoute, discardRecording, listRoutes, readLocalFile, readRoute, runRoute, saveUserRoute, startRecording,
  stopRouteSession, useRouteStudioStore, type RouteSummary,
} from '@/services/routeStudioService';
import { RouteMapCanvas, type MapCanvasHandle, type MapInfo } from './RouteMapCanvas';

const field = 'w-full rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs mp-field';
const HISTORY_LIMIT = 100;
const BLOCKING_MODAL_SELECTOR =
  '[role="dialog"], [aria-modal="true"], [data-mp-blocking-modal="true"], dialog[open]';
const EDITABLE_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA']);

/** True when a dialog/modal other than an enclosing container around `editorRoot` is open. */
export function hasOpenBlockingModal(editorRoot?: Element | null): boolean {
  if (typeof document === 'undefined') return false;
  for (const modal of document.querySelectorAll(BLOCKING_MODAL_SELECTOR)) {
    if (!editorRoot || !modal.contains(editorRoot)) return true;
  }
  return false;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  return EDITABLE_TAGS.has(target.tagName.toUpperCase()) || target.isContentEditable;
}

export type RouteEditorShortcut = 'undo' | 'redo' | 'delete' | 'escape' | 'toggleAdd';

export function resolveRouteEditorShortcut(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'defaultPrevented' | 'isComposing' | 'target'>,
  options: {
    hasBlockingModal: boolean;
    selected: number | null;
    readOnly: boolean;
  },
): RouteEditorShortcut | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (options.hasBlockingModal) return null;
  if (isEditableTarget(event.target)) return null;

  const key = event.key.toLowerCase();
  const mod = event.ctrlKey || event.metaKey;
  if (mod && !event.altKey && key === 'z') {
    return event.shiftKey ? 'redo' : 'undo';
  }
  if (mod && !event.altKey && key === 'y') {
    return 'redo';
  }
  if (
    (event.key === 'Delete' || event.key === 'Backspace') &&
    !mod &&
    !event.altKey &&
    options.selected !== null &&
    !options.readOnly
  ) {
    return 'delete';
  }
  if (event.key === 'Escape') {
    return 'escape';
  }
  if (key === 'a' && !mod && !event.altKey) {
    return 'toggleAdd';
  }
  return null;
}

/** Key points name their key, so a recorded run of attacks or bell presses reads at a glance. */
function pointLabel(point: RoutePoint) {
  const label = actionLabel(point.action);
  if (point.action !== 'key') return label;
  const key = routeKeyLabel(String(point.params?.key ?? ''));
  const hold = Number(point.params?.hold);
  const times = Number(point.params?.times);
  const held = hold >= 0.5 ? ` ${i18n.t('routeEditor.holdLabel', { seconds: hold })}` : '';
  return `${label} · ${key}${held}${times > 1 ? ` ×${times}` : ''}`;
}

const HOTKEY_LEGEND = [
  ['F6', 'hotkeyMark'],
  ['F7', 'hotkeyCollect'],
  ['F8', 'hotkeyWait'],
  ['F9', 'hotkeyFish'],
  ['F10', 'hotkeyFall'],
] as const;
const STATE_KEYS: Record<string, string> = {
  starting: 'stateStarting', recording: 'stateRecording', paused: 'statePaused', lost: 'stateLost',
  waiting_focus: 'stateWaitingFocus', finished: 'stateFinished', failed: 'stateFailed',
};
function stateText(state: string) {
  const key = STATE_KEYS[state];
  return key ? i18n.t(`routeEditor.${key}`) : state;
}

/** Unexplored map areas are pure black in the reference image; let the page show through. */
function withoutVoid(image: HTMLImageElement) {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let index = 0; index < pixels.data.length; index += 4) {
    if (pixels.data[index] <= 2 && pixels.data[index+1] <= 2 && pixels.data[index+2] <= 2) pixels.data[index+3] = 0;
  }
  context.putImageData(pixels, 0, 0);
  return canvas;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block"><span className="mb-1 block text-xs text-text-secondary">{label}</span>{children}</label>;
}

function NumberField({ label, value, min, max, step = 1, onChange }: {
  label: string; value: number; min: number; max: number; step?: number; onChange: (value: number) => void;
}) {
  return <Field label={label}><input type="number" className={field} value={value} min={min} max={max} step={step}
    onChange={(event) => {
      const next = Number(event.target.value);
      if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, next)));
    }} /></Field>;
}

function CheckpointEditor({ value, known, map, fallback, disabled = false, onChange }: {
  value?: Checkpoint; known: Checkpoint[]; map: string; fallback: { x: number; y: number }; disabled?: boolean; onChange: (value?: Checkpoint) => void;
}) {
  const { t } = useTranslation();
  const custom = value && !known.some((item) => item.name === value.name);
  return <div className="space-y-2">
    <SelectDropdown
      align="start"
      ariaLabel={t('routeEditor.checkpointAria')}
      disabled={disabled}
      value={custom ? '__custom' : value?.name ?? ''}
      onChange={(name) => {
        if (!name) return onChange(undefined);
        if (name === '__custom') return onChange({ name: '', province: '', region: '', ...fallback });
        onChange(known.find((item) => item.name === name));
      }}
      triggerClassName="!h-8 text-xs"
      minMenuWidth={180}
      options={[
        { value: '', label: t('routeEditor.noTeleport') },
        ...known.map((item) => ({ value: item.name, label: item.name })),
        { value: '__custom', label: t('routeEditor.otherCheckpoint') },
      ]}
    />
    {custom && <div className="grid grid-cols-2 gap-2 rounded-lg bg-bg-tertiary p-2">
      <div className="col-span-2"><Field label={t('routeEditor.checkpointName')}><input className={field} value={value.name} onChange={(event) => onChange({ ...value, name: event.target.value })} /></Field></div>
      <Field label={t('routeEditor.province')}><input className={field} value={value.province} placeholder={map === 'home' ? t('routeEditor.homePlaceholder') : t('routeEditor.provincePlaceholder')} onChange={(event) => onChange({ ...value, province: event.target.value })} /></Field>
      <Field label={t('routeEditor.region')}><input className={field} value={value.region} placeholder={t('routeEditor.regionPlaceholder')} onChange={(event) => onChange({ ...value, region: event.target.value })} /></Field>
      <NumberField label={t('routeEditor.mapX')} value={value.x} min={0} max={20000} step={0.1} onChange={(x) => onChange({ ...value, x })} />
      <NumberField label={t('routeEditor.mapY')} value={value.y} min={0} max={20000} step={0.1} onChange={(y) => onChange({ ...value, y })} />
    </div>}
  </div>;
}

function PointInspector({ point, index, known, map, readOnly, onChange, onRemove, onRun }: {
  point: RoutePoint; index: number; known: Checkpoint[]; map: string; readOnly: boolean;
  onChange: (point: RoutePoint) => void; onRemove: () => void; onRun: () => void;
}) {
  const { t } = useTranslation();
  const params = point.params ?? {};
  const set = (key: string, value: unknown) => onChange({ ...point, params: { ...params, [key]: value } });
  const action = point.action ?? '';
  return <fieldset disabled={readOnly} className="space-y-3 p-3">
    <div className="flex items-center gap-2">
      <h3 className="mr-auto text-sm font-semibold">{t('routeEditor.pointTitle', { index: index + 1 })}</h3>
      <button type="button" onClick={onRun} data-mp-tooltip="" aria-label={t('routeEditor.trialFromHere')} className="rounded-lg p-1.5 text-text-secondary hover:bg-bg-hover"><CirclePlay className="h-4 w-4" /></button>
      <button type="button" onClick={onRemove} data-mp-tooltip="" aria-label={t('routeEditor.deletePoint')} className="rounded-lg p-1.5 text-text-secondary hover:bg-bg-hover hover:text-error"><Trash2 className="h-4 w-4" /></button>
    </div>
    <div>
      <span className="mb-1.5 block text-xs text-text-secondary">{t('routeEditor.afterArrival')}</span>
      <div className="flex flex-wrap gap-1.5">
        {ACTIONS.map((item) => <button key={item.id || 'pass'} type="button" aria-pressed={action === item.id} data-mp-tooltip={actionHint(item.id)} onClick={() => action !== item.id && onChange(withAction(point, item.id))}
          className={clsx('inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors',
            action === item.id ? 'mp-btn-selected' : 'border-border text-text-secondary hover:bg-bg-hover')}>
          {item.color && <span className="h-2 w-2 rounded-full" style={{ background: item.color }} />}{actionLabel(item.id)}
        </button>)}
      </div>
      <p className="mt-1.5 text-xs leading-5 text-text-muted">{actionHint(action)}</p>
    </div>
    {action === 'wait' && <NumberField label={t('routeEditor.waitSeconds')} value={Number(params.seconds ?? 3)} min={0} max={60} step={0.5} onChange={(value) => set('seconds', value)} />}
    {action === 'insect' && <NumberField label={t('routeEditor.insectCount')} value={Number(params.count ?? 1)} min={1} max={20} onChange={(value) => set('count', value)} />}
    {action === 'fishing' && <div className="grid grid-cols-2 gap-2">
      <NumberField label={t('routeEditor.maxCasts')} value={Number(params.cast_count ?? 3)} min={1} max={20} onChange={(value) => set('cast_count', value)} />
      <NumberField label={t('routeEditor.waterHeading')} value={Number(params.facing_heading ?? 0)} min={0} max={359} onChange={(value) => set('facing_heading', value)} />
    </div>}
    {action === 'macro' && <Field label={t('routeEditor.macro')}><SelectDropdown align="start" ariaLabel={t('routeEditor.macro')} disabled={readOnly} value={String(params.id ?? '')} onChange={(val) => set('id', val)} triggerClassName="!h-8 text-xs" minMenuWidth={160} options={MACROS.map(([id]) => ({ value: id, label: macroLabel(id) }))} /></Field>}
    {action === 'key' && <div className="grid grid-cols-2 gap-2">
      <div className="col-span-2"><Field label={t('routeEditor.key')}><SelectDropdown align="start" ariaLabel={t('routeEditor.key')} disabled={readOnly} value={String(params.key ?? '')} onChange={(val) => set('key', val)} triggerClassName="!h-8 text-xs" minMenuWidth={160} options={ROUTE_KEYS.map(([id]) => ({ value: id, label: routeKeyLabel(id) }))} /></Field></div>
      <NumberField label={t('routeEditor.holdSeconds')} value={Number(params.hold ?? 0.1)} min={0} max={10} step={0.1} onChange={(value) => set('hold', value)} />
      <NumberField label={t('routeEditor.times')} value={Number(params.times ?? 1)} min={1} max={50} onChange={(value) => set('times', Math.round(value))} />
    </div>}
    {action === 'teleport' && <Field label={t('routeEditor.teleportTo')}>
      <CheckpointEditor value={params.checkpoint as Checkpoint | undefined} known={known} map={map} fallback={point} disabled={readOnly}
        onChange={(value) => set('checkpoint', value)} />
    </Field>}
    <div className="grid grid-cols-2 gap-2">
      <NumberField label={t('routeEditor.arrivalRadius')} value={point.radius} min={0.2} max={10} step={0.1} onChange={(radius) => onChange({ ...point, radius })} />
      <button type="button" role="switch" aria-checked={point.jump} onClick={() => onChange({ ...point, jump: !point.jump })}
        className="flex items-center justify-between self-end rounded-lg border border-border px-2.5 py-1.5 text-xs">{t('routeEditor.jumpThrough')}<SwitchTrack checked={point.jump} compact /></button>
      <NumberField label="X" value={point.x} min={0} max={20000} step={0.1} onChange={(x) => onChange({ ...point, x })} />
      <NumberField label="Y" value={point.y} min={0} max={20000} step={0.1} onChange={(y) => onChange({ ...point, y })} />
    </div>
  </fieldset>;
}

export function RouteEditorPage({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [maps, setMaps] = useState<MapInfo[]>([]);
  const [image, setImage] = useState<HTMLCanvasElement | null>(null);
  const [routes, setRoutes] = useState<{ user: RouteSummary[]; builtin: RouteSummary[] }>({ user: [], builtin: [] });
  const [route, setRoute] = useState<RouteDocument | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [tool, setTool] = useState<'select' | 'add'>('select');
  const [filter, setFilter] = useState<'all' | 'actions'>('all');
  const [saved, setSaved] = useState(true);
  const [recordMap, setRecordMap] = useState('miraland');
  const [tolerance, setTolerance] = useState(1);
  const [showBuiltin, setShowBuiltin] = useState(false);
  const [showChests, setShowChests] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<RouteSummary | null>(null);
  const [history, setHistory] = useState<{ past: RouteDocument[]; future: RouteDocument[] }>({ past: [], future: [] });
  const rootRef = useRef<HTMLDivElement>(null);
  const canvas = useRef<MapCanvasHandle>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dragStart = useRef<RouteDocument | null>(null);
  const { status, recording, finished } = useRouteStudioStore();
  const busy = status !== 'idle';

  const map = maps.find((item) => item.id === (route?.map ?? recording?.map ?? finished?.map ?? recordMap)) ?? null;
  const knownCheckpoints = useMemo(() => {
    const items = new Map<string, Checkpoint>();
    for (const summary of routes.builtin) if (summary.teleport && summary.map === map?.id) items.set(summary.teleport.name, summary.teleport);
    return [...items.values()];
  }, [routes.builtin, map?.id]);

  const refresh = useCallback(() => listRoutes().then(setRoutes).catch((error) => toast.error(String(error))), []);
  useEffect(() => {
    if (!isTauri()) return;
    void refresh();
    readLocalFile('resource/navigation/maps.json').then((text) => {
      const items = JSON.parse(text).maps as { id: string; title: string; width: number; height: number; image: string }[];
      setMaps(items.map((item) => ({ id: item.id, title: item.title, width: item.width, height: item.height,
        // The full Miraland map is too heavy for an image element; its quarter scale reads fine.
        image: `resource/navigation/${item.width > 8192 ? item.image.replace('.png', '_bigmap.png') : item.image}` })));
    }).catch((error) => toast.error(String(error)));
  }, [refresh]);

  const imagePath = map?.image;
  useEffect(() => {
    if (!imagePath) return;
    let cancelled = false;
    setImage(null);
    invoke<string>('read_local_file_base64', { filename: imagePath }).then((data) => {
      const next = new Image();
      next.onload = () => { if (!cancelled) setImage(withoutVoid(next)); };
      next.src = `data:image/png;base64,${data}`;
    }).catch((error) => toast.error(String(error)));
    return () => { cancelled = true; };
  }, [imagePath]);

  // Every edit is one undo step and saves shortly after, so nothing needs a save button.
  const commit = useCallback((next: RouteDocument, previous?: RouteDocument) => {
    setRoute((current) => {
      const base = previous ?? current;
      if (base) setHistory((value) => ({ past: [...value.past, base].slice(-HISTORY_LIMIT), future: [] }));
      return next;
    });
    setSaved(false);
  }, []);

  useEffect(() => {
    if (!route || saved || readOnly) return;
    const timer = window.setTimeout(() => {
      saveUserRoute(route).then(() => { setSaved(true); void refresh(); }).catch((error) => toast.error(String(error)));
    }, 500);
    return () => window.clearTimeout(timer);
  }, [route, saved, readOnly, refresh]);

  const open = useCallback(async (summary: RouteSummary) => {
    try {
      const document = await readRoute(summary);
      setRoute(document);
      setReadOnly(summary.builtin);
      setSelected(null);
      setSaved(true);
      setHistory({ past: [], future: [] });
      setTimeout(() => canvas.current?.fit(), 60);
    } catch (error) {
      toast.error(t('routeEditor.openFailed', { error: String(error) }));
    }
  }, [t]);

  const undo = useCallback(() => {
    setHistory((value) => {
      const previous = value.past[value.past.length-1];
      if (!previous || !route) return value;
      setRoute(previous);
      setSaved(false);
      setSelected(null);
      return { past: value.past.slice(0, -1), future: [route, ...value.future] };
    });
  }, [route]);
  const redo = useCallback(() => {
    setHistory((value) => {
      const next = value.future[0];
      if (!next || !route) return value;
      setRoute(next);
      setSaved(false);
      setSelected(null);
      return { past: [...value.past, route], future: value.future.slice(1) };
    });
  }, [route]);

  const setPoints = (points: RoutePoint[]) => route && commit({ ...route, points });
  const removePoint = useCallback((index: number) => {
    if (!route) return;
    commit({ ...route, points: route.points.filter((_, position) => position !== index) });
    setSelected(route.points.length > 1 ? Math.max(0, index-1) : null);
  }, [route, commit]);
  const movePoint = (index: number, delta: number) => {
    if (!route) return;
    const points = [...route.points];
    const target = index+delta;
    if (target < 0 || target >= points.length) return;
    [points[index], points[target]] = [points[target], points[index]];
    setPoints(points);
    setSelected(target);
  };

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const action = resolveRouteEditorShortcut(event, {
        hasBlockingModal: pendingDelete !== null || hasOpenBlockingModal(rootRef.current),
        selected,
        readOnly,
      });
      if (!action) return;
      if (action === 'undo') {
        event.preventDefault();
        undo();
      } else if (action === 'redo') {
        event.preventDefault();
        redo();
      } else if (action === 'delete' && selected !== null) {
        event.preventDefault();
        removePoint(selected);
      } else if (action === 'escape') {
        setSelected(null);
        setTool('select');
      } else if (action === 'toggleAdd') {
        setTool((value) => value === 'add' ? 'select' : 'add');
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [undo, redo, removePoint, selected, readOnly, pendingDelete]);

  const createRoute = (mapId = map?.id ?? recordMap) => {
    const title = maps.find((item) => item.id === mapId)?.title ?? '';
    const next = newRoute(mapId, t('routeEditor.defaultTitle', { map: title, n: routes.user.length + 1 }));
    setRoute(next);
    setReadOnly(false);
    setSelected(null);
    setSaved(false);
    setHistory({ past: [], future: [] });
    setTool('add');
    return next;
  };
  const saveAsCopy = () => {
    if (!route) return;
    setRoute({ ...route, id: newRouteId(), title: `${route.title}${t('routeEditor.copySuffix')}` });
    setReadOnly(false);
    setSaved(false);
  };
  const remove = async (summary: RouteSummary) => {
    setPendingDelete(null);
    // Close it first, or a pending autosave could write the deleted route back.
    if (route?.id === summary.id) setRoute(null);
    await deleteUserRoute(summary.id).catch((error) => toast.error(String(error)));
    void refresh();
  };
  const importFile = async (file?: File) => {
    if (!file) return;
    try {
      const next = parseRouteFile(await file.text());
      if (!maps.some((item) => item.id === next.map)) throw new Error(t('routeEditor.unsupportedMap'));
      setRoute(next);
      setReadOnly(false);
      setSelected(null);
      setSaved(false);
      setHistory({ past: [], future: [] });
      setTimeout(() => canvas.current?.fit(), 60);
      toast.success(t('routeEditor.imported'));
    } catch (error) {
      toast.error(t('routeEditor.importFailed', { error: error instanceof Error ? error.message : String(error) }));
    }
  };
  const exportRoute = async () => {
    if (!route) return;
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const path = await save({ defaultPath: `${route.title || route.id}.json`, filters: [{ name: t('routeEditor.exportFilter'), extensions: ['json'] }] });
      if (!path) return;
      const { writeTextFile } = await import('@tauri-apps/plugin-fs');
      await writeTextFile(path, JSON.stringify(route, null, 2));
      toast.success(t('routeEditor.exported'));
    } catch (error) {
      toast.error(t('routeEditor.exportFailed', { error: String(error) }));
    }
  };
  const copyRoute = async () => {
    if (!route) return;
    await navigator.clipboard.writeText(JSON.stringify(route, null, 2));
    toast.success(t('routeEditor.copied'));
  };

  const issues = useMemo(
    () => (route ? routeIssues(route, map ?? undefined) : []),
    [route, map, i18n.language],
  );
  const errors = issues.filter((issue) => issue.level === 'error');
  const preview = useMemo(() => finished ? pointsFromRecording(finished, tolerance) : null, [finished, tolerance]);

  // Show the whole recording as soon as it ends, wherever the view was.
  useEffect(() => {
    if (finished) setTimeout(() => canvas.current?.fit(), 60);
  }, [finished]);

  const keepRecording = () => {
    if (!finished || !preview) return;
    const base = route && !readOnly && route.map === finished.map ? route : null;
    const target = base ?? newRoute(finished.map, t('routeEditor.defaultTitle', { map: maps.find((item) => item.id === finished.map)?.title ?? '', n: routes.user.length + 1 }));
    if (!base) {
      setHistory({ past: [], future: [] });
      setReadOnly(false);
    }
    commit({ ...target, points: [...target.points, ...preview] }, base ?? undefined);
    setSelected(null);
    discardRecording();
    setTimeout(() => canvas.current?.fit(), 60);
  };

  const trial = async (mode: 'full' | 'movement', start = 0) => {
    if (!route) return;
    if (errors.length) {
      toast.error(errors[0].text);
      if (errors[0].index !== undefined) setSelected(errors[0].index);
      return;
    }
    try {
      const path = readOnly ? routes.builtin.find((item) => item.id === route.id)?.path : await saveUserRoute(route);
      if (!path) throw new Error(t('routeEditor.missingFile'));
      setSaved(true);
      await runRoute(path, mode, start);
    } catch (error) {
      toast.error(String(error));
    }
  };
  const addToTasks = async () => {
    if (!route || readOnly) return;
    const path = await saveUserRoute(route);
    const state = useAppStore.getState();
    const instanceId = state.activeInstanceId;
    if (!instanceId) return;
    state.addTaskToInstance(instanceId, { name: 'custom_route', option: ['CustomRouteFile'] });
    const tasks = useAppStore.getState().instances.find((item) => item.id === instanceId)?.selectedTasks ?? [];
    const task = tasks[tasks.length-1];
    if (task) {
      state.setTaskOptionValue(instanceId, task.id, 'CustomRouteFile', { type: 'input', values: { file: path } });
      state.renameTask(instanceId, task.id, route.title);
    }
    toast.success(t('routeEditor.addedToTasks'));
  };

  const point = route && selected !== null ? route.points[selected] : null;
  const rows = route ? route.points.map((item, index) => ({ item, index })).filter(({ item }) => filter === 'all' || item.action || item.jump) : [];
  const length = route ? routeLength(route.points) : 0;

  return <div ref={rootRef} className="flex min-h-0 flex-1 flex-col bg-bg-primary text-text-primary">
    <header className="flex items-center gap-2 border-b border-border bg-bg-secondary px-4 py-2">
      <button onClick={onClose} data-mp-tooltip={t('chrome.shell.backToTasks')} aria-label={t('chrome.shell.backToTasks')} className="rounded-lg p-2 hover:bg-bg-hover"><ArrowLeft className="h-4 w-4" /></button>
      <Route className="h-5 w-5 text-accent-secondary" />
      {route ? <input aria-label={t('routeEditor.nameAria')} value={route.title ?? ''} disabled={readOnly} onChange={(event) => commit({ ...route, title: event.target.value })}
        className="min-w-0 max-w-sm flex-1 rounded-lg border border-transparent bg-transparent px-2 py-1 text-base font-semibold outline-none hover:border-border focus:border-accent disabled:hover:border-transparent" />
        : <h1 className="text-lg font-semibold">{t('routeEditor.title')}</h1>}
      {route && !readOnly && <span className="flex items-center gap-1 text-xs text-text-muted">{saved ? <><Check className="h-3 w-3" />{t('routeEditor.saved')}</> : <><Loader2 className="h-3 w-3 animate-spin" />{t('routeEditor.saving')}</>}</span>}
      <span className="ml-auto flex items-center gap-1.5">
        {route && <>
          <button onClick={undo} disabled={!history.past.length} data-mp-tooltip="" aria-label={t('routeEditor.undo')} className="rounded-lg p-2 hover:bg-bg-hover disabled:opacity-30"><Undo2 className="h-4 w-4" /></button>
          <button onClick={redo} disabled={!history.future.length} data-mp-tooltip="" aria-label={t('routeEditor.redo')} className="rounded-lg p-2 hover:bg-bg-hover disabled:opacity-30"><Redo2 className="h-4 w-4" /></button>
          <button onClick={() => void copyRoute()} data-mp-tooltip="" aria-label={t('routeEditor.copyShare')} className="rounded-lg p-2 hover:bg-bg-hover"><Copy className="h-4 w-4" /></button>
          {readOnly ? <button onClick={saveAsCopy} className={primaryButton}><Plus className="h-3.5 w-3.5" />{t('routeEditor.saveAsMine')}</button> : <button onClick={() => void addToTasks()} disabled={Boolean(errors.length)} className={secondaryButton}><ListPlus className="h-3.5 w-3.5" />{t('routeEditor.addToTasks')}</button>}
          <button onClick={() => void trial('movement')} disabled={busy} data-mp-tooltip={t('routeEditor.trialWalkTitle')} className={secondaryButton}><Footprints className="h-3.5 w-3.5" />{t('routeEditor.trialWalk')}</button>
          <button onClick={() => void trial('full')} disabled={busy} className={primaryButton}><CirclePlay className="h-3.5 w-3.5" />{t('routeEditor.trialRun')}</button>
        </>}
      </span>
    </header>

    <div className="flex min-h-0 flex-1">
      <aside className="flex w-56 shrink-0 flex-col border-r border-border bg-bg-secondary">
        <div className="grid grid-cols-2 gap-1.5 p-2.5">
          <button onClick={() => createRoute()} className={clsx(primaryButton, 'col-span-2 justify-center')}><Plus className="h-3.5 w-3.5" />{t('routeEditor.newRoute')}</button>
          <button onClick={() => fileInput.current?.click()} data-mp-tooltip={t('routeEditor.importTitle')} className={clsx(secondaryButton, 'justify-center')}><FileInput className="h-3.5 w-3.5" />{t('routeEditor.import')}</button>
          <button onClick={() => void exportRoute()} disabled={!route} data-mp-tooltip={route ? t('routeEditor.exportTitle') : t('routeEditor.exportNeedRoute')} className={clsx(secondaryButton, 'justify-center')}><FileOutput className="h-3.5 w-3.5" />{t('routeEditor.export')}</button>
          <input ref={fileInput} type="file" accept=".json" className="hidden" onChange={(event) => { void importFile(event.target.files?.[0]); event.target.value = ''; }} />
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
          {!routes.user.length && <p className="px-2 py-6 text-center text-xs leading-5 text-text-muted">{t('routeEditor.emptyRoutes')}<br />{t('routeEditor.emptyRoutesHint')}</p>}
          {routes.user.map((item) => <div key={item.id} className={clsx('group mb-1 flex items-center rounded-lg', route?.id === item.id ? 'bg-accent/10 text-accent' : 'hover:bg-bg-hover')}>
            <button onClick={() => void open(item)} className="min-w-0 flex-1 px-2.5 py-2 text-left">
              <span className="block truncate text-xs font-medium">{item.title || item.id}</span>
              <span className="block text-caption text-text-muted">{maps.find((value) => value.id === item.map)?.title} · {t('routeEditor.pointCountShort', { count: item.points })}</span>
            </button>
            <button onClick={() => void revealItemInDir(item.path)} data-mp-tooltip="" aria-label={t('routeEditor.openFolder')} className="hidden p-1.5 text-text-muted hover:text-text-primary group-hover:block [@media(any-hover:none)]:block"><FolderOpen className="h-3.5 w-3.5" /></button>
            <button onClick={() => setPendingDelete(item)} data-mp-tooltip="" aria-label={t('routeEditor.delete')} className="hidden p-1.5 pr-2 text-text-muted hover:text-error group-hover:block [@media(any-hover:none)]:block"><Trash2 className="h-3.5 w-3.5" /></button>
          </div>)}
          <button onClick={() => setShowBuiltin(!showBuiltin)} className="mt-2 flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover">
            {t('routeEditor.builtinHeader')}<span className="tabular-nums text-text-muted">{routes.builtin.length}</span>
          </button>
          {showBuiltin && routes.builtin.map((item) => <button key={item.id} onClick={() => void open(item)}
            className={clsx('mb-0.5 block w-full truncate rounded-lg px-2.5 py-1.5 text-left text-xs', route?.id === item.id ? 'mp-btn-selected' : 'text-text-secondary hover:bg-bg-hover')}>{item.title || item.id}</button>)}
        </div>
      </aside>

      <main className="relative min-w-0 flex-1">
        <RouteMapCanvas ref={canvas} map={map} image={image} points={route?.points ?? []} preview={preview} samples={recording?.samples ?? finished?.samples}
          pose={recording?.pose} chests={showChests ? SKETCH_CHESTS.filter((c) => c.map === map?.id) : undefined}
          selected={selected} tool={tool} readOnly={readOnly || !route}
          onSelect={setSelected}
          onMove={(index, x, y, done) => {
            if (!route) return;
            if (!dragStart.current) dragStart.current = route;
            const points = route.points.map((item, position) => position === index ? { ...item, x, y } : item);
            if (done) {
              commit({ ...route, points }, dragStart.current);
              dragStart.current = null;
            } else {
              setRoute({ ...route, points });
            }
          }}
          onInsert={(after, x, y) => {
            if (!route) return;
            const points = [...route.points];
            points.splice(after+1, 0, { x, y, radius: 1, jump: false });
            setPoints(points);
            setSelected(after+1);
          }} />

        <div className="absolute left-3 top-3 flex flex-col gap-1 rounded-xl border border-border bg-bg-secondary/95 p-1 shadow-sm">
          <button onClick={() => setTool('select')} data-mp-tooltip="" aria-label={t('routeEditor.selectDrag')} aria-pressed={tool === 'select'} className={clsx('rounded-lg p-2', tool === 'select' ? 'mp-btn-selected' : 'hover:bg-bg-hover')}><MousePointer2 className="h-4 w-4" /></button>
          <button onClick={() => setTool('add')} disabled={!route || readOnly} data-mp-tooltip="" aria-label={t('routeEditor.addPointTitle')} aria-pressed={tool === 'add'} className={clsx('rounded-lg p-2 disabled:opacity-30', tool === 'add' ? 'mp-btn-selected' : 'hover:bg-bg-hover')}><Plus className="h-4 w-4" /></button>
          <span className="mx-1.5 my-0.5 h-px bg-border" />
          <button onClick={() => canvas.current?.zoom(1.4)} data-mp-tooltip="" aria-label={t('routeEditor.zoomIn')} className="rounded-lg p-2 hover:bg-bg-hover"><Plus className="h-4 w-4" /></button>
          <button onClick={() => canvas.current?.zoom(1/1.4)} data-mp-tooltip="" aria-label={t('routeEditor.zoomOut')} className="rounded-lg p-2 hover:bg-bg-hover"><Minus className="h-4 w-4" /></button>
          <button onClick={() => canvas.current?.fit()} data-mp-tooltip="" aria-label={t('routeEditor.fitRoute')} className="rounded-lg p-2 hover:bg-bg-hover"><Maximize className="h-4 w-4" /></button>
          <span className="mx-1.5 my-0.5 h-px bg-border" />
          <button onClick={() => setShowChests((prev) => !prev)} data-mp-tooltip="" aria-label={t('routeEditor.showChests')} aria-pressed={showChests}
            className={clsx('rounded-lg p-2', showChests ? 'mp-btn-selected' : 'hover:bg-bg-hover')}><Gift className="h-4 w-4" /></button>
        </div>

        {readOnly && <p className="absolute left-1/2 top-3 -translate-x-1/2 rounded-full border border-border bg-bg-secondary/95 px-3 py-1 text-xs text-text-secondary shadow-sm">{t('routeEditor.builtinReadonly')}</p>}

        <div className="absolute bottom-4 left-1/2 w-max max-w-[calc(100%-2rem)] -translate-x-1/2">
          {status === 'recording' || status === 'starting' && recording ? <div className="rounded-2xl border border-border bg-bg-secondary/95 px-4 py-3 shadow-lg">
            <div className="flex items-center gap-3">
              <span className={clsx('h-2.5 w-2.5 rounded-full', recording?.state === 'recording' ? 'animate-pulse bg-error' : 'bg-warning')} />
              <div className="min-w-40">
                <p className="text-sm font-medium" role="status">{stateText(recording?.state ?? 'starting')}</p>
                <p className="text-xs tabular-nums text-text-muted">{recording?.message || t('routeEditor.samplesMarks', { samples: recording?.samples.length ?? 0, events: recording?.events.length ?? 0 })}</p>
              </div>
              <button onClick={stopRouteSession} className={primaryButton}><Square className="h-3.5 w-3.5" />{t('routeEditor.endRecording')}</button>
            </div>
            <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border pt-2 text-xs text-text-secondary">
              <span className="text-text-muted">{t('routeEditor.autoRecordHint')}</span>
              {HOTKEY_LEGEND.map(([key, label]) => <span key={key}><kbd className="rounded border border-border bg-bg-primary px-1 text-caption">{key}</kbd> {t(`routeEditor.${label}`)}</span>)}
            </p>
          </div> : status === 'running' || status === 'starting' || status === 'stopping' ? <div className="flex items-center gap-3 rounded-2xl border border-border bg-bg-secondary/95 px-4 py-2.5 shadow-lg">
            <Loader2 className="h-4 w-4 animate-spin text-accent" />
            <p className="text-sm" role="status">{status === 'running' ? t('routeEditor.runPaused') : status === 'stopping' ? t('routeEditor.stopping') : t('routeEditor.preparing')}</p>
            <button onClick={stopRouteSession} disabled={status === 'stopping'} className={secondaryButton}><Square className="h-3.5 w-3.5" />{t('routeEditor.stop')}</button>
          </div> : finished ? <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-bg-secondary/95 px-4 py-3 shadow-lg">
            <div>
              <p className="text-sm font-medium">{t('routeEditor.recordedSummary', { samples: finished.samples.length, points: preview?.length ?? 0 })}</p>
              {finished.message && <p className="text-xs text-warning">{finished.message}</p>}
            </div>
            <label className="flex items-center gap-2 text-xs text-text-secondary">{t('routeEditor.denser')}
              <Slider min={0.2} max={4} step={0.1} value={tolerance} onChange={setTolerance} className="w-28" label={t('routeEditor.simplifyAria')} />{t('routeEditor.simpler')}</label>
            <button onClick={discardRecording} className={secondaryButton}><X className="h-3.5 w-3.5" />{t('routeEditor.discard')}</button>
            <button onClick={keepRecording} className={primaryButton}><Check className="h-3.5 w-3.5" />{route && !readOnly && route.map === finished.map && route.points.length ? t('routeEditor.appendRoute') : t('routeEditor.saveAsRoute')}</button>
          </div> : <div className="flex items-center gap-2 rounded-2xl border border-border bg-bg-secondary/95 px-3 py-2 shadow-lg">
            <SelectDropdown
              align="start"
              ariaLabel={t('routeEditor.recordMapAria')}
              value={route?.map ?? recordMap}
              disabled={Boolean(route?.points.length)}
              onChange={(val) => {
                setRecordMap(val);
                if (route && !route.points.length) setRoute({ ...route, map: val });
              }}
              className="min-w-[128px]"
              triggerClassName="!h-8 text-xs"
              minMenuWidth={160}
              options={maps.map((item) => ({ value: item.id, label: item.title }))}
            />
            <button onClick={() => void startRecording(route?.map ?? recordMap)} className="inline-flex items-center gap-2 rounded-lg bg-error px-3.5 py-1.5 text-xs font-medium text-on-error hover:opacity-90">
              <span className="h-2 w-2 rounded-full bg-current" />{t('routeEditor.startRecording')}
            </button>
          </div>}
        </div>
      </main>

      <aside className="flex w-80 shrink-0 flex-col border-l border-border bg-bg-secondary">
        {route ? <>
          <div className="space-y-2 border-b border-border p-3">
            <div className="flex items-baseline gap-4 text-xs text-text-secondary">
              <span><strong className="text-base font-semibold tabular-nums text-text-primary">{route.points.length}</strong> {t('routeEditor.statPoints')}</span>
              <span><strong className="text-base font-semibold tabular-nums text-text-primary">{route.points.filter((item) => item.action).length}</strong> {t('routeEditor.statActions')}</span>
              <span><strong className="text-base font-semibold tabular-nums text-text-primary">{Math.round(length)}</strong> {t('routeEditor.statDistance')}</span>
            </div>
            <Field label={t('routeEditor.startCheckpoint')}>
              <fieldset disabled={readOnly}>
                <CheckpointEditor value={route.teleport} known={knownCheckpoints} map={route.map} fallback={route.points[0] ?? { x: 0, y: 0 }}
                  onChange={(teleport) => {
                    const next = { ...route };
                    if (teleport) next.teleport = teleport; else delete next.teleport;
                    commit(next);
                  }} />
              </fieldset>
            </Field>
            {issues.length > 0 && <ul className="space-y-1">
              {issues.slice(0, 4).map((issue) => <li key={issue.text}>
                <button onClick={() => {
                  if (issue.index === undefined) return;
                  setSelected(issue.index);
                  const target = route.points[issue.index];
                  canvas.current?.focus(target.x, target.y);
                }} className={clsx('mp-hover-overlay flex w-full items-start gap-1.5 rounded-lg px-2 py-1 text-left text-xs leading-5', issue.level === 'error' ? 'bg-error/10 text-error' : 'bg-warning/10 text-warning')}>
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{issue.text}
                </button>
              </li>)}
            </ul>}
          </div>
          {point && selected !== null && <div className="border-b border-border">
            <PointInspector point={point} index={selected} known={knownCheckpoints} map={route.map} readOnly={readOnly}
              onChange={(next) => setPoints(route.points.map((item, index) => index === selected ? next : item))}
              onRemove={() => removePoint(selected)} onRun={() => void trial('full', selected)} />
          </div>}
          <div className="flex items-center justify-between px-3 pb-1 pt-2.5">
            <h3 className="text-xs font-semibold text-text-secondary">{t('routeEditor.points')}</h3>
            <Segmented
              semantic="toggle"
              ariaLabel={t('routeEditor.points')}
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: t('routeEditor.filterAll') },
                { value: 'actions', label: t('routeEditor.filterActions') },
              ]}
            />
          </div>
          <ol className="min-h-0 flex-1 overflow-auto px-2 pb-2">
            {rows.map(({ item, index }) => <li key={index} className={clsx('group flex items-center rounded-lg text-xs', selected === index ? 'mp-btn-selected' : 'hover:bg-bg-hover')}>
              <button onClick={() => {
                setSelected(index);
                canvas.current?.focus(item.x, item.y);
              }} className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left">
                <span className="w-7 shrink-0 text-right tabular-nums text-text-muted">{index+1}</span>
                <span className="h-2 w-2 shrink-0 rounded-full border border-border" style={item.action ? { background: actionMeta(item.action).color, borderColor: 'transparent' } : undefined} />
                <span className={clsx('truncate', !item.action && 'text-text-secondary')}>{pointLabel(item)}{item.jump && <span className="ml-1 text-warning">{t('routeEditor.jumpMark')}</span>}</span>
              </button>
              {!readOnly && <span className="hidden pr-1 group-hover:flex [@media(any-hover:none)]:flex">
                <button onClick={() => movePoint(index, -1)} data-mp-tooltip="" aria-label={t('routeEditor.moveUp')} className="rounded p-1 text-text-muted hover:text-text-primary"><ArrowUp className="h-3 w-3" /></button>
                <button onClick={() => movePoint(index, 1)} data-mp-tooltip="" aria-label={t('routeEditor.moveDown')} className="rounded p-1 text-text-muted hover:text-text-primary"><ArrowDown className="h-3 w-3" /></button>
              </span>}
            </li>)}
          </ol>
        </> : <div className="flex flex-1 flex-col justify-center gap-4 p-6 text-sm leading-6 text-text-secondary">
          <h2 className="text-base font-semibold text-text-primary">{t('routeEditor.guideTitle')}</h2>
          <p><strong className="text-text-primary">{t('routeEditor.guide1Title')}</strong><br />{t('routeEditor.guide1Body')}</p>
          <p><strong className="text-text-primary">{t('routeEditor.guide2Title')}</strong><br />{t('routeEditor.guide2Body')}</p>
          <p><strong className="text-text-primary">{t('routeEditor.guide3Title')}</strong><br />{t('routeEditor.guide3Body')}</p>
        </div>}
      </aside>
    </div>
    <ConfirmDialog open={pendingDelete !== null} title={t('routeEditor.deleteTitle')}
      message={t('routeEditor.deleteMessage', { name: pendingDelete?.title || pendingDelete?.id })}
      cancelText={t('common.cancel')} confirmText={t('common.delete')} destructive
      onCancel={() => setPendingDelete(null)}
      onConfirm={() => { if (pendingDelete) void remove(pendingDelete); }} />
  </div>;
}

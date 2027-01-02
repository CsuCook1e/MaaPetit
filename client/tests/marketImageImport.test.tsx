// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mocks = vi.hoisted(() => ({
  marketImageOcr: vi.fn(),
  onDragDrop: vi.fn(),
  readDrop: vi.fn(),
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  parse: vi.fn(),
}));

vi.mock('@/services/marketImageOcr', () => ({ marketImageOcr: mocks.marketImageOcr }));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: mocks.onDragDrop }),
}));
vi.mock('@/utils/tileArtDesktop', () => ({ readDrop: mocks.readDrop }));
vi.mock('@/utils/paths', () => ({ isTauri: () => true }));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/utils/externalUrl', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/features/aggregator/AggregatorDialog', () => ({ buttonClass: 'mp-btn' }));
vi.mock('@/services/marketImageParse', async importOriginal => {
  const actual = await importOriginal<typeof import('@/services/marketImageParse')>();
  return {
    ...actual,
    parseMarketImage: mocks.parse,
    computeSlotRois: () => [],
    shouldRunRefinement: () => false,
  };
});

import { MarketImageImport } from '@/features/aggregator/MarketImageImport';

const goodPayload = {
  source: 'hyg_wet_market', version: 1, captured_at: 0, region: 'prod_gf_cn', timezone: 8,
  identity: { starCode: 'AB12CD34', uid: '100000001', nickname: '示例昵称' },
  shop: { refresh_end_at: 0, next_refresh_at: 0, items: [{ id: '', name: '商品甲' }, { id: '', name: '商品乙' }] },
  vegetables: { refresh_end_at: 0, next_refresh_at: 0, items: [] },
};

function makeFile(): File {
  return new File([new Uint8Array([1, 2, 3])], 'share.png', { type: 'image/png' });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('MarketImageImport 生命周期', () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  let host: HTMLDivElement;
  let root: Root;
  let dropHandler: ((event: { payload: unknown }) => void) | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.onDragDrop.mockImplementation((cb: (e: { payload: unknown }) => void) => { dropHandler = cb; return Promise.resolve(() => {}); });
    host = document.createElement('div');
    document.body.appendChild(host);
    const target = document.createElement('textarea');
    target.setAttribute('data-market-drop', 'shop');
    host.appendChild(target);
    // jsdom does not implement elementFromPoint; provide the hit directly.
    document.elementFromPoint = () => target;
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
    vi.restoreAllMocks();
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    dropHandler = undefined;
  });

  function render(generation = 0, onNames = vi.fn(), onBusyChange = vi.fn()) {
    root = createRoot(host);
    act(() => { root.render(<MarketImageImport channel="shop" generation={generation} onBusyChange={onBusyChange} onNames={onNames} />); });
    return { onNames, onBusyChange };
  }

  it('挂载后按钮与引导词渲染（桌面门内）', () => {
    render();
    expect(host.querySelector('button')).toBeTruthy();
    expect(host.textContent).toContain('aggregator.marketImage.dropHint');
  });

  it('StrictMode 双挂载后首次扫描可正常回填', async () => {
    const onNames = vi.fn();
    mocks.marketImageOcr.mockResolvedValue({ width: 1500, height: 1000, boxes: [], slots: [] });
    mocks.parse.mockReturnValue({ payload: goodPayload, issues: [] });
    const strictRoot = createRoot(host);
    await act(async () => {
      strictRoot.render(
        <StrictMode>
          <MarketImageImport channel="shop" generation={0} onNames={onNames} />
        </StrictMode>,
      );
    });
    await act(async () => {
      const event = new Event('paste', { cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [makeFile()] } });
      document.dispatchEvent(event);
    });
    expect(onNames).toHaveBeenCalledWith(['商品甲', '商品乙'], goodPayload.identity);
    root = strictRoot;
  });

  it('卸载后在途结果丢弃且不回填', async () => {
    const onNames = vi.fn();
    const gate = deferred<{ width: number; height: number; boxes: never[]; slots: never[] }>();
    mocks.marketImageOcr.mockReturnValue(gate.promise);
    mocks.parse.mockReturnValue({ payload: goodPayload, issues: [] });
    render(0, onNames);
    let pasted = false;
    act(() => {
      const event = new Event('paste', { cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [makeFile()] } });
      document.dispatchEvent(event);
      pasted = event.defaultPrevented;
    });
    expect(pasted).toBe(true);
    act(() => { root.unmount(); });
    gate.resolve({ width: 1500, height: 1000, boxes: [], slots: [] });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(onNames).not.toHaveBeenCalled();
    root = createRoot(host); // afterEach 需要一个新 root 收尾
    act(() => { root.render(null); });
  });

  it('readDrop 延迟期间代次变化 → 不回填也不弹错（E1）', async () => {
    const onNames = vi.fn();
    const onBusyChange = vi.fn();
    const dropGate = deferred<File>();
    mocks.readDrop.mockReturnValue(dropGate.promise);
    mocks.marketImageOcr.mockResolvedValue({ width: 1500, height: 1000, boxes: [], slots: [] });
    mocks.parse.mockReturnValue({ payload: goodPayload, issues: [] });
    render(0, onNames, onBusyChange);
    await act(async () => {}); // 冲刷 effect 里的动态 import，拿到 dropHandler
    act(() => { dropHandler?.({ payload: { type: 'drop', paths: ['C:/tmp/share.png'], position: { x: 10, y: 10 } } }); });
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    // 用户在文件读取期间清空了草稿（代次 +1）
    const nextRoot = root;
    act(() => {
      nextRoot.render(<MarketImageImport channel="shop" generation={1} onBusyChange={onBusyChange} onNames={onNames} />);
    });
    await act(async () => { dropGate.resolve(makeFile()); });
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(onNames).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });
});

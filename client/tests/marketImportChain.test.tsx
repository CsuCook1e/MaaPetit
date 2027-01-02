// @vitest-environment jsdom
// Full-chain tests: paste event → service (mocked host only) → real parse →
// real kernel helpers → real fill hooks → form state. Nothing internal is
// called directly, so any bypass of the upstream filters fails here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRef, useState } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import veg from './fixtures/market-image/veg.json';
import vegSlots from './fixtures/market-image/veg-slots.json';
import type { AggregatorIdentity } from '@/records/aggregator';

const mocks = vi.hoisted(() => ({
  marketImageOcr: vi.fn(),
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock('@/services/marketImageOcr', () => ({ marketImageOcr: mocks.marketImageOcr }));
vi.mock('@/utils/paths', async importOriginal => ({ ...(await importOriginal<typeof import('@/utils/paths')>()), isTauri: () => true }));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/utils/externalUrl', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/features/aggregator/AggregatorDialog', () => ({ buttonClass: 'mp-btn' }));

import { MarketImageImport } from '@/features/aggregator/MarketImageImport';
import { useMarketImportFill, type KeyedVegetableRow } from '@/features/aggregator/useMarketImportFill';

const identityOf = (over: Partial<AggregatorIdentity> = {}): AggregatorIdentity => ({ starCode: '', authorName: '', authorUid: '', ...over });
const tCalls: Array<[string, unknown]> = [];

function Harness({ channel, initialNames, initialIdentity }: {
  channel: 'shop' | 'vegetable_price';
  initialNames: string;
  initialIdentity: AggregatorIdentity;
}) {
  const t = ((key: string, opts?: unknown) => { tCalls.push([key, opts]); return key; }) as never;
  const [identity, setIdentity] = useState(initialIdentity);
  const [names, setNames] = useState(initialNames);
  const namesRef = useRef(names);
  const [vegetables, setVegetables] = useState<KeyedVegetableRow[]>([]);
  const fill = useMarketImportFill({ t, identity, setIdentity, setNames, namesRef, setVegetables, vegetables, starterIdentity: initialIdentity });
  return (
    <div>
      <textarea readOnly data-market-drop={channel} value={names} />
      <MarketImageImport channel={channel} generation={0} onNames={fill.onNames} onRows={fill.onRows} />
      <span data-testid="names">{names}</span>
      <span data-testid="identity">{JSON.stringify(identity)}</span>
      <span data-testid="vegetables">{JSON.stringify(vegetables)}</span>
    </div>
  );
}

const pasteImage = () => new File([new Uint8Array([1, 2, 3])], 'share.png', { type: 'image/png' });
// 夹具截止日在过去；链上组件用真实时钟，把分享图截止推到远期；并转为 IPC DTO 形态
const future = (boxes: { text: string; box: [number, number, number, number]; score: number }[]) =>
  boxes.map(b => ({ text: b.text.replace('2026-12-28', '2999-12-31'), x: b.box[0], y: b.box[1], w: b.box[2], h: b.box[3], score: b.score }));

async function paste(file: File) {
  await act(async () => {
    const event = new Event('paste', { cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files: [file] } });
    document.dispatchEvent(event);
    await new Promise(r => setTimeout(r, 0));
  });
}

describe('F4/F2/F1 完整链', () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.marketImageOcr.mockReset();
    tCalls.length = 0;
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
  });

  function render(channel: 'shop' | 'vegetable_price', initialNames = '', initialIdentity = identityOf()) {
    root = createRoot(host);
    act(() => { root.render(<Harness channel={channel} initialNames={initialNames} initialIdentity={initialIdentity} />); });
  }

  const shopBox = (text: string, x: number, y: number) => ({ text, x, y, w: 200, h: 55, score: 0.99 });

  it('F4: 「A,B」按发布链拆分为两条；49 件+拆分后只收 1 条并提示截断', async () => {
    const base = Array.from({ length: 49 }, (_, i) => `旧物${i}`).join('\n');
    const boxes = [
      { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.99 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.99 },
      { text: '2999-12-31 20:00:00前', x: 354, y: 581, w: 489, h: 50, score: 0.99 },
      shopBox('红衣,蓝裤', 375, 900), shopBox('第二件左', 375, 1250),
      shopBox('右侧一品', 984, 900), shopBox('右侧二品', 984, 1250),
    ];
    mocks.marketImageOcr
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes, slots: [] })
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes: [], slots: [] });
    render('shop', base);
    await paste(pasteImage());
        const lines = host.querySelector<HTMLElement>('[data-testid="names"]')!.textContent!.split('\n');
    expect(lines).toHaveLength(50);
    expect(lines[49]).toBe('红衣');
    expect(lines).not.toContain('蓝裤');
    expect(tCalls).toContainEqual(['aggregator.marketImage.capacityTruncated', { count: 4 }]);
    expect(tCalls).toContainEqual(['aggregator.marketImage.copiedShop', { count: 1 }]);
  });

  it('F4: 两个合法名被 OCR 合并为一条「A,B」时完整链收两条', async () => {
    const boxes = [
      { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.99 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.99 },
      shopBox('红衣,蓝裤', 375, 900), shopBox('第二件左', 375, 1250),
      shopBox('右侧一品', 984, 900), shopBox('右侧二品', 984, 1250),
    ];
    mocks.marketImageOcr
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes, slots: [] })
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes: [], slots: [] });
    render('shop', '旧物0');
    await paste(pasteImage());
    const lines = host.querySelector<HTMLElement>('[data-testid="names"]')!.textContent!.split('\n');
    expect(lines).toEqual(['旧物0', '红衣', '蓝裤', '第二件左', '右侧一品', '右侧二品']);
  });

  it('F4: 总长 >15 字的合法合并商品名整链拆分通过，超长单项仅计一次 rejected', async () => {
    const boxes = [
      { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.99 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.99 },
      shopBox('塔法创想礼盒·二,白色蝴蝶结发箍', 375, 900),
      shopBox('一二三四五六七八九十一二三四五六,蓝伶恐龙睡衣', 375, 1250),
      shopBox('右侧一品', 984, 900), shopBox('右侧二品', 984, 1250),
    ];
    mocks.marketImageOcr
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes, slots: [] })
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes: [], slots: [] });
    render('shop', '旧物0');
    await paste(pasteImage());
    const lines = host.querySelector<HTMLElement>('[data-testid="names"]')!.textContent!.split('\n');
    expect(lines).toEqual(['旧物0', '塔法创想礼盒·二', '白色蝴蝶结发箍', '蓝伶恐龙睡衣', '右侧一品', '右侧二品']);
    const rejectedToasts = mocks.toast.warning.mock.calls.filter(([msg]) => String(msg).includes('rejected'));
    expect(rejectedToasts).toHaveLength(1);
    expect(tCalls).toContainEqual(['aggregator.marketImage.copiedShop', { count: 5 }]);
  });

  it('F2: 单列宣传图整链拒收——names 状态原样，目录核对无从发起', async () => {
    const boxes = [
      { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.99 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.99 },
      shopBox('全场好物低价来袭', 375, 900), shopBox('限时优惠不容错过', 375, 1250), shopBox('更多惊喜等你发现', 375, 1600),
    ];
    mocks.marketImageOcr.mockResolvedValueOnce({ width: 1500, height: 2000, boxes, slots: [] }).mockResolvedValueOnce({ width: 1500, height: 2000, boxes: [], slots: [] });
    render('shop', '原稿一\n原稿二');
    await paste(pasteImage());
    expect(host.querySelector<HTMLElement>('[data-testid="names"]')!.textContent).toBe('原稿一\n原稿二');
    expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining('not_market_image'));
  });

  it('F1: 商店通道——空身份整链补全三字段', async () => {
    const boxes = [
      { text: '示例昵称', x: 357, y: 240, w: 220, h: 50, score: 0.99 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.99 },
      { text: '星空码:AB12CD34', x: 357, y: 368, w: 390, h: 50, score: 0.99 },
      { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.99 },
      shopBox('左侧一品', 375, 900), shopBox('左侧二品', 375, 1250),
      shopBox('右侧一品', 984, 900), shopBox('右侧二品', 984, 1250),
    ];
    mocks.marketImageOcr
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes, slots: [] })
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes: [], slots: [] });
    render('shop', '', identityOf());
    await paste(pasteImage());
    expect(JSON.parse(host.querySelector<HTMLElement>('[data-testid="identity"]')!.textContent!)).toEqual({
      starCode: 'AB12CD34', authorName: '示例昵称', authorUid: '100000001',
    });
  });

  it('F1: 商店通道——空星空码但已有甲昵称时导入乙分享图，保留原身份并提示 conflict', async () => {
    const partialPlayerA = identityOf({ authorName: '甲' });
    const boxes = [
      { text: '示例昵称', x: 357, y: 240, w: 220, h: 50, score: 0.99 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.99 },
      { text: '星空码:AB12CD34', x: 357, y: 368, w: 390, h: 50, score: 0.99 },
      { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.99 },
      shopBox('左侧一品', 375, 900), shopBox('左侧二品', 375, 1250),
      shopBox('右侧一品', 984, 900), shopBox('右侧二品', 984, 1250),
    ];
    mocks.marketImageOcr
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes, slots: [] })
      .mockResolvedValueOnce({ width: 1500, height: 4770, boxes: [], slots: [] });
    render('shop', '', partialPlayerA);
    await paste(pasteImage());
    expect(JSON.parse(host.querySelector<HTMLElement>('[data-testid="identity"]')!.textContent!)).toEqual(partialPlayerA);
    expect(mocks.toast.warning).toHaveBeenCalledWith(expect.stringContaining('identity_conflict'));
    expect(tCalls).toContainEqual(['aggregator.marketImage.copiedShop', { count: 4 }]);
  });

  it('F1: 菜价通道——导入好友菜价仅回填新增行 owner，不改顶层身份也不误弹 identity_conflict', async () => {
    const otherPlayer = identityOf({ starCode: 'AAAAAAAA1', authorName: '甲', authorUid: '111111111' });
    mocks.marketImageOcr
      .mockResolvedValueOnce({ width: veg.shape[1], height: veg.shape[0], boxes: future(veg.boxes as never), slots: [] })
      .mockResolvedValueOnce({ width: veg.shape[1], height: veg.shape[0], boxes: [], slots: (vegSlots.slots as never[]).map((s: { text: string; box: [number, number, number, number]; score: number }[]) => s.map(b => ({ text: b.text, x: b.box[0], y: b.box[1], w: b.box[2], h: b.box[3], score: b.score }))) });
    render('vegetable_price', '', otherPlayer);
    await paste(pasteImage());
    expect(JSON.parse(host.querySelector<HTMLElement>('[data-testid="identity"]')!.textContent!)).toEqual(otherPlayer);
    expect(mocks.toast.warning).not.toHaveBeenCalledWith(expect.stringContaining('identity_conflict'));
    const filledRows = JSON.parse(host.querySelector<HTMLElement>('[data-testid="vegetables"]')!.textContent!) as KeyedVegetableRow[];
    expect(filledRows).toHaveLength(3);
    for (const row of filledRows) {
      expect({ starCode: row.starCode, authorName: row.authorName, gameUid: row.gameUid }).toEqual({
        starCode: 'AB12CD34', authorName: '示例昵称', gameUid: '100000001',
      });
    }
    expect(tCalls).toContainEqual(['aggregator.marketImage.copiedVegetable', { count: 3 }]);
  });
});

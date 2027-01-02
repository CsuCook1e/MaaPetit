import { describe, expect, it } from 'vitest';
import veg from './fixtures/market-image/veg.json';
import shop from './fixtures/market-image/shop.json';
import vegSlots from './fixtures/market-image/veg-slots.json';
import shopSlots from './fixtures/market-image/shop-slots.json';
import {
  parseMarketImage, computeSlotRois, isFatalMarketImageIssue, isMarketDropTarget, shouldRunRefinement,
  type OcrBoxDto,
} from '@/services/marketImageParse';
import { vegetableRowsFromPayload, shopNamesFromPayload } from '@/services/marketImport';

type FixtureBox = { text: string; box: [number, number, number, number]; score: number };
const toDto = (boxes: FixtureBox[]): OcrBoxDto[] =>
  boxes.map(b => ({ text: b.text, x: b.box[0], y: b.box[1], w: b.box[2], h: b.box[3], score: b.score }));
const slotDtos = (slots: { slots: FixtureBox[][] }): OcrBoxDto[][] => slots.slots.map(toDto);

// 夹具截止时刻为 2026-12-28 20:00(+08)；成功路径显式传历史 now，防真实时间推移致过期误判
const NOW = Date.parse('2026-12-28T18:00:00+08:00');

const vegBoxes = toDto(veg.boxes as FixtureBox[]);
const shopBoxes = toDto(shop.boxes as FixtureBox[]);

describe('parseMarketImage: 今日菜市', () => {
  it('菜市图：标题/身份/截止/3 菜价（含 ROI 补检个位数 9）', () => {
    const r = parseMarketImage(vegBoxes, slotDtos(vegSlots), 'vegetable_price', veg.shape[1], NOW);
    expect(r.issues.filter(i => isFatalMarketImageIssue(i.code))).toEqual([]);
    expect(r.payload?.identity).toEqual({ starCode: 'AB12CD34', uid: '100000001', nickname: '示例昵称' });
    expect(r.payload?.vegetables.items).toEqual([
      { id: '', crop: '水稻', price: 9 }, { id: '', crop: '茄子', price: 38 }, { id: '', crop: '菠萝', price: 16 },
    ]);
    expect(r.payload?.vegetables.refresh_end_at).toBe(Date.parse('2026-12-28T20:00:00+08:00'));
  });
  it('无槽位补检时水稻价格缺失，仅两行', () => {
    const r = parseMarketImage(vegBoxes, [], 'vegetable_price', veg.shape[1], NOW);
    expect(r.payload?.vegetables.items.map(i => i.crop)).toEqual(['茄子', '菠萝']);
  });
  it('类型门禁：菜市图传商店对话框报 type_mismatch', () => {
    const r = parseMarketImage(vegBoxes, [], 'shop', veg.shape[1]);
    expect(r.payload).toBeNull();
    expect(r.issues.map(i => i.code)).toContain('type_mismatch');
    expect(r.issues.some(i => i.code === 'type_mismatch' && isFatalMarketImageIssue(i.code))).toBe(true);
  });
});

describe('parseMarketImage: 格连商店', () => {
  const r = parseMarketImage(shopBoxes, slotDtos(shopSlots), 'shop', shop.shape[1], NOW);
  const names = r.payload?.shop.items.map(i => i.name) ?? [];
  it('商店图：26 件含 3 处多行拼接与尾字补检', () => {
    expect(r.issues.filter(i => isFatalMarketImageIssue(i.code))).toEqual([]);
    expect(names).toHaveLength(26);
    expect(names).toContain('灰色长款羽绒服');
    expect(names).toContain('白色蝴蝶结发箍');
    expect(names).toContain('红伞之森落地灯');
    expect(names).toContain('塔法创想礼盒·二');
    expect(names).toContain('蓝伶恐龙睡衣');
  });
  it('页脚/尾注噪声不进商品名', () => {
    expect(names.some(n => n.includes('扫码') || n.includes('好星友市集') || n.includes('随心挑'))).toBe(false);
  });
  it('750 宽半尺寸夹具仍 26 组（SLOT_GAP 随宽度缩放）', () => {
    const half = shopBoxes.map(b => ({ ...b, x: Math.round(b.x / 2), y: Math.round(b.y / 2), w: Math.round(b.w / 2), h: Math.round(b.h / 2) }));
    const r = parseMarketImage(half, [], 'shop', 750, NOW);
    const ns = r.payload?.shop.items.map(i => i.name) ?? [];
    expect(ns).toHaveLength(26);
    expect(ns).toContain('灰色长款羽绒服');
    expect(ns).toContain('红伞之森落地灯');
  });
  it('身份同样解析', () => {
    expect(r.payload?.identity.uid).toBe('100000001');
    expect(r.payload?.shop.refresh_end_at).toBe(Date.parse('2026-12-29T06:00:00+08:00'));
  });
  it('半角片假名中点 ･(U+FF65) 与 ・(U+30FB) 归一为目录规范名 ·(U+00B7)', () => {
    const variant: OcrBoxDto[] = shopBoxes.map(b => b.text === '塔法创想礼盒·' ? { ...b, text: '塔法创想礼盒･二' } : b);
    variant.push({ text: '塔法创想礼盒・三', x: 375, y: 3900, w: 200, h: 50, score: 0.99 });
    const rr = parseMarketImage(variant, [], 'shop', shop.shape[1], NOW);
    const ns = rr.payload?.shop.items.map(i => i.name) ?? [];
    expect(ns).toContain('塔法创想礼盒·二');
    expect(ns).toContain('塔法创想礼盒·三');
    expect(ns.some(n => n.includes('･') || n.includes('・'))).toBe(false);
  });
  it('杂散单字噪声槽被过滤：不产生错位与多出商品', () => {
    // 指挥会话 debug2 根因：末列带间距>120 的杂散「一」独立成槽 → 全图 27 槽 vs 槽位 26 → refine 错位双拼
    const withStray: OcrBoxDto[] = [...shopBoxes, { text: '一', x: 1182, y: 3900, w: 40, h: 50, score: 0.9 }];
    const rr = parseMarketImage(withStray, slotDtos(shopSlots), 'shop', shop.shape[1], NOW);
    const ns = rr.payload?.shop.items.map(i => i.name) ?? [];
    expect(ns).toHaveLength(26);
    expect(ns).not.toContain('一');
    expect(ns).toContain('缤纷气球组2号');
    expect(ns.filter(n => n.startsWith('缤纷气球组2号')).length).toBe(1);
    expect(computeSlotRois(withStray, 'shop', shop.shape[1])).toHaveLength(26);
  });
  it('C2 缺截止框时头部框仍严格隔离：标题/星空码/昵称不入商品', () => {
    const noDeadline = shopBoxes.filter(b => !/前$/.test(b.text));
    const rr = parseMarketImage(noDeadline, slotDtos(shopSlots), 'shop', shop.shape[1]);
    const ns = rr.payload?.shop.items.map(i => i.name) ?? [];
    expect(ns).toHaveLength(26);
    expect(ns.some(n => n.includes('格连商店') || n.includes('星空码') || n.includes('示例昵称') || /^uid/.test(n))).toBe(false);
    expect(computeSlotRois(noDeadline, 'shop', shop.shape[1])).toHaveLength(26);
  });
  it('D3 商店删截止框后昵称仍取身份区大字', () => {
    const noDeadline = shopBoxes.filter(b => !/前$/.test(b.text));
    const rr = parseMarketImage(noDeadline, [], 'shop', shop.shape[1]);
    expect(rr.payload?.identity.nickname).toBe('示例昵称');
  });
});

describe('parseMarketImage: 异常输入', () => {
  it('非市集图报 not_market_image', () => {
    const junk: OcrBoxDto[] = [
      { text: '随便一段文字', x: 100, y: 100, w: 200, h: 40, score: 0.99 },
    ];
    const r = parseMarketImage(junk, [], 'vegetable_price', 1000);
    expect(r.payload).toBeNull();
    expect(r.issues.map(i => i.code)).toContain('not_market_image');
  });
  it('空输入报 not_market_image，不抛异常', () => {
    expect(parseMarketImage([], [], 'shop', 1500).issues.map(i => i.code)).toContain('not_market_image');
  });
  it('缺 score 或畸形字段的框按无效丢弃（类型误传防御）', () => {
    const broken = [
      { text: '今日菜市', x: 350, y: 480, w: 271, h: 86, score: 0.9 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.98 },
      { text: '2026-12-28 20:00:00前', x: 352, y: 581, w: 491, h: 50, score: 0.99 },
      { text: '水稻', x: 389, y: 803, w: 146, h: 86, score: 0.999 },
      { text: '12', x: NaN, y: 810, w: 50, h: 40, score: 0.99 },
      { text: '茄子', x: 389, y: 1079, w: 148, h: 85 } as unknown as OcrBoxDto,
    ];
    const r = parseMarketImage(broken, [], 'vegetable_price', 1500);
    expect(r.issues.map(i => i.code)).not.toContain('not_market_image');
    // NaN 坐标与缺 score 的框被丢弃后没有任何作物-价格配对 → no_data 而非崩溃
    expect(r.payload).toBeNull();
    expect(r.issues.map(i => i.code)).toContain('no_data');
  });
  it('超过 50 件走内核截断并提示（非致命，与菜价通道一致）', () => {
    const boxes: OcrBoxDto[] = [
      { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.999 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.98 },
    ];
    for (let i = 0; i < 60; i++) {
      boxes.push({ text: `商品${i}号名称`, x: 375 + (i % 2) * 600, y: 800 + Math.floor(i / 2) * 220, w: 281, h: 55, score: 0.99 });
    }
    const r = parseMarketImage(boxes, [], 'shop', 1500);
    expect(r.payload?.shop.items).toHaveLength(50);
    expect(r.issues.map(i => i.code)).toContain('truncated');
    expect(r.issues.filter(i => isFatalMarketImageIssue(i.code))).toEqual([]);
  });
  it('过期图阻止导入：payload 为 null 且 expired 为致命', () => {
    const now = Date.parse('2026-12-28T21:00:00+08:00');
    const r = parseMarketImage(vegBoxes, slotDtos(vegSlots), 'vegetable_price', veg.shape[1], now);
    expect(r.payload).toBeNull();
    expect(r.issues.map(i => i.code)).toContain('expired');
    expect(r.issues.filter(i => isFatalMarketImageIssue(i.code)).map(i => i.code)).toContain('expired');
  });
});

describe('D3 昵称空间约束', () => {
  it('删截止框：水稻不被误判为昵称、首行不被吞', () => {
    const noDeadline = vegBoxes.filter(b => !/前$/.test(b.text));
    const r = parseMarketImage(noDeadline, slotDtos(vegSlots), 'vegetable_price', veg.shape[1]);
    expect(r.payload?.identity.nickname).toBe('示例昵称');
    expect(r.payload?.vegetables.items.map(i => i.crop)).toEqual(['水稻', '茄子', '菠萝']);
  });
  it('删截止框+昵称框：昵称为空且三行完整', () => {
    const stripped = vegBoxes.filter(b => !/前$/.test(b.text) && b.text !== '示例昵称');
    const r = parseMarketImage(stripped, slotDtos(vegSlots), 'vegetable_price', veg.shape[1]);
    expect(r.payload?.identity.nickname).toBe('');
    expect(r.payload?.vegetables.items.map(i => `${i.crop}:${i.price}`)).toEqual(['水稻:9', '茄子:38', '菠萝:16']);
  });
});

describe('E2 UID 严格 9 位', () => {
  const withUid = (uid: string) => vegBoxes.map(b => b.text.startsWith('uid') ? { ...b, text: `uid:${uid}` } : b);
  it('9 位通过', () => {
    const r = parseMarketImage(withUid('123456789'), slotDtos(vegSlots), 'vegetable_price', veg.shape[1], NOW);
    expect(r.payload?.identity.uid).toBe('123456789');
    expect(r.issues.map(i => i.code)).not.toContain('uid_invalid');
  });
  it('8 位不回填且提示 uid_invalid（非致命）', () => {
    const r = parseMarketImage(withUid('12345678'), slotDtos(vegSlots), 'vegetable_price', veg.shape[1], NOW);
    expect(r.payload?.identity.uid).toBe('');
    expect(r.issues.map(i => i.code)).toContain('uid_invalid');
    expect(r.issues.filter(i => isFatalMarketImageIssue(i.code))).toEqual([]);
  });
  it('10 位不回填不截断，payload 数据仍在', () => {
    const r = parseMarketImage(withUid('1234567890'), slotDtos(vegSlots), 'vegetable_price', veg.shape[1], NOW);
    expect(r.payload?.identity.uid).toBe('');
    expect(r.payload?.vegetables.items).toHaveLength(3);
    expect(r.issues.map(i => i.code)).toContain('uid_invalid');
  });
});

describe('E4 结构门禁与身份文本隔离', () => {
  it('仅标题误中的普通截图 → not_market_image', () => {
    const shot: OcrBoxDto[] = [
      { text: '格连商店', x: 100, y: 80, w: 280, h: 60, score: 0.99 },
      { text: '随便商品甲', x: 375, y: 900, w: 200, h: 55, score: 0.99 },
      { text: '随便商品乙', x: 984, y: 920, w: 200, h: 55, score: 0.99 },
    ];
    const r = parseMarketImage(shot, [], 'shop', 1500);
    expect(r.payload).toBeNull();
    expect(r.issues.map(i => i.code)).toContain('not_market_image');
  });
  it('有锚点但双列带内 CJK 槽不足 3 个 → not_market_image', () => {
    const shot: OcrBoxDto[] = [
      { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.99 },
      { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.98 },
      { text: '随便商品甲', x: 375, y: 900, w: 200, h: 55, score: 0.99 },
      { text: '随便商品乙', x: 984, y: 920, w: 200, h: 55, score: 0.99 },
    ];
    const r = parseMarketImage(shot, [], 'shop', 1500);
    expect(r.issues.map(i => i.code)).toContain('not_market_image');
  });
  it('身份文本变体不进商品候选（防误入目录查询）', () => {
    const variant: OcrBoxDto[] = [...shopBoxes,
      { text: '星空码易混名', x: 375, y: 1150, w: 200, h: 55, score: 0.99 },
      { text: 'UID100000001', x: 984, y: 1160, w: 200, h: 55, score: 0.99 },
      { text: '2027-01-01 00:00:00前', x: 375, y: 1250, w: 400, h: 55, score: 0.99 },
    ];
    const r = parseMarketImage(variant, slotDtos(shopSlots), 'shop', shop.shape[1], NOW);
    const ns = r.payload?.shop.items.map(i => i.name) ?? [];
    expect(ns.some(n => n.includes('星空码') || /uid/i.test(n) || n.includes('前'))).toBe(false);
    expect(ns).toHaveLength(26);
  });
  it('菜价作物名零命中 → not_market_image（而非 no_data）', () => {
    const noCrops = vegBoxes.filter(b => !['水稻', '茄子', '菠萝'].includes(b.text));
    const r = parseMarketImage(noCrops, [], 'vegetable_price', veg.shape[1], NOW);
    expect(r.issues.map(i => i.code)).toContain('not_market_image');
  });
});

describe('F2 双列结构门禁', () => {
  const anchor: OcrBoxDto[] = [
    { text: '格连商店', x: 333, y: 481, w: 286, h: 85, score: 0.99 },
    { text: 'uid:100000001', x: 357, y: 308, w: 390, h: 50, score: 0.98 },
  ];
  it('单列长文本宣传图 → not_market_image（双列证据不足）', () => {
    const promo: OcrBoxDto[] = [...anchor,
      { text: '全场好物低价来袭', x: 375, y: 900, w: 280, h: 60, score: 0.99 },
      { text: '限时优惠不容错过', x: 375, y: 1200, w: 280, h: 60, score: 0.99 },
      { text: '更多惊喜等你发现', x: 375, y: 1500, w: 280, h: 60, score: 0.99 },
    ];
    const r = parseMarketImage(promo, [], 'shop', 1500);
    expect(r.payload).toBeNull();
    expect(r.issues.map(i => i.code)).toContain('not_market_image');
  });
  it('双列存在但行不对齐 → 拒', () => {
    const skewed: OcrBoxDto[] = [...anchor,
      { text: '左列商品甲', x: 375, y: 900, w: 280, h: 60, score: 0.99 },
      { text: '左列商品乙', x: 375, y: 1250, w: 280, h: 60, score: 0.99 },
      { text: '右列商品丙', x: 984, y: 3000, w: 280, h: 60, score: 0.99 },
      { text: '右列商品丁', x: 984, y: 3350, w: 280, h: 60, score: 0.99 },
    ];
    const r = parseMarketImage(skewed, [], 'shop', 1500);
    expect(r.issues.map(i => i.code)).toContain('not_market_image');
  });
  it('首行页脚漏识（删扫码框）→ 仍 26 件且宣传尾行不混入', () => {
    const noAnchorLine = shopBoxes.filter(b => !b.text.includes('扫码'));
    const r = parseMarketImage(noAnchorLine, slotDtos(shopSlots), 'shop', shop.shape[1], NOW);
    const ns = r.payload?.shop.items.map(i => i.name) ?? [];
    expect(ns).toHaveLength(26);
    expect(ns.some(n => n.includes('随心挑') || n.includes('好价钱'))).toBe(false);
  });
});

describe('C4 精识别门槛', () => {
  it('数据缺失类 fatal 不阻断精识别，模板类阻断', () => {
    expect(shouldRunRefinement([{ code: 'no_data' }])).toBe(true);
    expect(shouldRunRefinement([{ code: 'truncated' }])).toBe(true);
    expect(shouldRunRefinement([{ code: 'not_market_image' }])).toBe(false);
    expect(shouldRunRefinement([{ code: 'type_mismatch' }])).toBe(false);
    expect(shouldRunRefinement([{ code: 'expired' }])).toBe(false);
  });
  it('全图价格全漏时经 slots 恢复 3 行菜价', () => {
    const noPrice = vegBoxes.filter(b => !/^\d+$/.test(b.text));
    const first = parseMarketImage(noPrice, [], 'vegetable_price', veg.shape[1]);
    expect(first.payload).toBeNull();
    expect(first.issues.map(i => i.code)).toContain('no_data');
    expect(shouldRunRefinement(first.issues)).toBe(true);
    const final = parseMarketImage(noPrice, slotDtos(vegSlots), 'vegetable_price', veg.shape[1], NOW);
    expect(final.payload?.vegetables.items).toEqual([
      { id: '', crop: '水稻', price: 9 }, { id: '', crop: '茄子', price: 38 }, { id: '', crop: '菠萝', price: 16 },
    ]);
  });
});

describe('isMarketDropTarget', () => {
  const inShop = { closest: (sel: string) => (sel === '[data-market-drop="shop"]' ? {} : null) };
  const inVeg = { closest: (sel: string) => (sel === '[data-market-drop="vegetable_price"]' ? {} : null) };
  const outside = { closest: () => null };
  it('命中带本通道 data-market-drop 锚点为 true，其余为 false', () => {
    expect(isMarketDropTarget(inShop, 'shop')).toBe(true);
    expect(isMarketDropTarget(inShop, 'vegetable_price')).toBe(false);
    expect(isMarketDropTarget(inVeg, 'vegetable_price')).toBe(true);
    expect(isMarketDropTarget(outside, 'shop')).toBe(false);
    expect(isMarketDropTarget(null, 'shop')).toBe(false);
  });
});

describe('computeSlotRois / refineWithSlots', () => {
  it('菜价每行一个价格区 ROI，商店每槽位一个包围盒 ROI', () => {
    expect(computeSlotRois(vegBoxes, 'vegetable_price', 1500)).toHaveLength(3);
    expect(computeSlotRois(shopBoxes, 'shop', 1500)).toHaveLength(26);
  });
  it('越界价格与未知作物由内核拒收', () => {
    const p = parseMarketImage(vegBoxes, slotDtos(vegSlots), 'vegetable_price', veg.shape[1], NOW).payload;
    expect(p).not.toBeNull();
    if (!p) return;
    const rows = vegetableRowsFromPayload({
      ...p,
      vegetables: {
        ...p.vegetables,
        items: [
          ...p.vegetables.items,
          { id: '', crop: '水稻', price: 999 },
          { id: '', crop: '神秘瓜', price: 10 },
        ],
      },
    });
    expect(rows.rejected).toEqual([
      { crop: '水稻', reason: 'price_out_of_range' },
      { crop: '神秘瓜', reason: 'unknown_crop' },
    ]);
    expect(rows.rows.map(x => `${x.cropName}:${x.price}`)).toEqual(['水稻:9', '茄子:38', '菠萝:16']);
  });
  it('商店超 15 字名称由内核拒收', () => {
    const p = parseMarketImage(shopBoxes, slotDtos(shopSlots), 'shop', shop.shape[1], NOW).payload;
    if (!p) throw new Error('payload missing');
    const names = shopNamesFromPayload({
      ...p,
      shop: { ...p.shop, items: [...p.shop.items, { id: '', name: '一二三四五六七八九十一二三四五六' }] },
    });
    expect(names.rejected).toEqual(['一二三四五六七八九十一二三四五六']);
  });
});

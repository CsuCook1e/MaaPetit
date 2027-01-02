import { describe, expect, it } from 'vitest';
import { buildVegetableOwner, planShopFill, planVegetableFill, resolveIdentityFill, type KeyedVegetableRow } from '@/features/aggregator/useMarketImportFill';
import { isStaleRequest } from '@/services/marketImageParse';
import type { AggregatorIdentity } from '@/records/aggregator';

const starter: AggregatorIdentity = { starCode: 'AB12CD34', authorName: '示例昵称', authorUid: '100000001' };
const row = (over: Partial<KeyedVegetableRow> = {}): KeyedVegetableRow => ({
  rowId: 'r1', starCode: starter.starCode, authorName: starter.authorName, gameUid: starter.authorUid,
  cropName: '小麦', price: '', note: '', ...over,
});
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ cropName: '水稻', price: String(6 + (i % 19)) }));

describe('planVegetableFill', () => {
  it('未编辑初始行被替换', () => {
    const p = planVegetableFill([row()], rows(3), starter);
    expect(p.base).toEqual([]);
    expect(p.added).toBe(3);
    expect(p.dropped).toBe(0);
    expect(p.filled).toHaveLength(3);
  });
  it('单行已编辑（备注/作物/价格任一）→ 保留并追加', () => {
    for (const edited of [row({ note: 'x' }), row({ cropName: '茄子' }), row({ price: '12' }), row({ starCode: 'ZZZZ1111' })]) {
      const p = planVegetableFill([edited], rows(2), starter);
      expect(p.base).toHaveLength(1);
      expect(p.base[0]).toBe(edited);
      expect(p.added).toBe(2);
    }
  });
  it('49 行 + 3 → added=1、dropped=2', () => {
    const many = Array.from({ length: 49 }, (_, i) => row({ rowId: `r${i}`, price: '10' }));
    const p = planVegetableFill(many, rows(3), starter);
    expect(p.added).toBe(1);
    expect(p.dropped).toBe(2);
    expect(p.filled).toHaveLength(1);
  });
  it('50 行 + 3 → added=0、dropped=3（调用方仅发 capacityFull）', () => {
    const full = Array.from({ length: 50 }, (_, i) => row({ rowId: `r${i}`, price: '10' }));
    const p = planVegetableFill(full, rows(3), starter);
    expect(p.added).toBe(0);
    expect(p.dropped).toBe(3);
    expect(p.filled).toEqual([]);
    expect(p.base).toHaveLength(50);
  });
  it('C1 识别期间外部加行/改备注 → 以最新 prev 计算，编辑不丢', () => {
    const edited = [row(), row({ rowId: 'r2', cropName: '茄子', price: '20', note: '自留备注' })];
    const p = planVegetableFill(edited, rows(3), starter);
    expect(p.base).toHaveLength(2);
    expect(p.base[1].note).toBe('自留备注');
    expect(p.added).toBe(3);
  });
  it('C1 识别期间被清空 → 正常填充不报错', () => {
    const p = planVegetableFill([], rows(3), starter);
    expect(p.base).toEqual([]);
    expect(p.added).toBe(3);
  });
  it('C1 初始行中途被编辑成满额身份 → 不满足未编辑判定，保留追加', () => {
    const changed = [row({ starCode: 'OTHER999' })];
    const p = planVegetableFill(changed, rows(3), starter);
    expect(p.base).toHaveLength(1);
    expect(p.added).toBe(3);
  });
});

describe('planShopFill 容量截断', () => {
  const namesOf = (raw: string) => raw.split('\n').filter(Boolean);
  it('49 件 + 3 新 → 保 50、added=1、dropped=2（公式与菜价通道一致）', () => {
    const existing = Array.from({ length: 49 }, (_, i) => `旧物${i}`).join('\n');
    const p = planShopFill(existing, ['新物A', '新物B', '新物C']);
    expect(namesOf(p.next)).toHaveLength(50);
    expect(p.added).toBe(1);
    expect(p.dropped).toBe(2);
    expect(p.capacityFull).toBe(false);
  });
  it('含重复：49 件 + 3（1 重复）→ 51 行 → dropped=1', () => {
    const existing = Array.from({ length: 49 }, (_, i) => `旧物${i}`).join('\n');
    const p = planShopFill(existing, ['旧物7', '新物A', '新物B']);
    expect(namesOf(p.next)).toHaveLength(50);
    expect(p.duplicates).toBe(1);
    expect(p.added).toBe(1);
    expect(p.dropped).toBe(1);
  });
  it('E5: 49 件 + 候选「A,B」按发布拆分口径 → 只收 A、dropped=1', () => {
    const existing = Array.from({ length: 49 }, (_, i) => `旧物${i}`).join('\n');
    const p = planShopFill(existing, ['A,B']);
    expect(p.added).toBe(1);
    expect(p.dropped).toBe(1);
    const lines = p.next.split('\n');
    expect(lines).toHaveLength(50);
    expect(lines[49]).toBe('A');
    expect(lines).not.toContain('B');
  });
  it('E5: 拆分后超 15 字的候选不占容量', () => {
    const p = planShopFill('旧物0', ['一二三四五六七八九十一二三四五六,正常物']);
    expect(p.added).toBe(1);
    expect(p.dropped).toBe(0);
    expect(p.next).toBe('旧物0\n正常物');
  });
  it('满 50 + 3 → added=0、capacityFull，且草稿原样不裁', () => {
    const existing = Array.from({ length: 50 }, (_, i) => `旧物${i}`).join('\n');
    const p = planShopFill(existing, ['新物A', '新物B', '新物C']);
    expect(p.added).toBe(0);
    expect(p.dropped).toBe(0);
    expect(p.capacityFull).toBe(true);
    expect(p.next).toBe(existing);
  });
  it('超额草稿 51 件 → 原样保留 + capacityFull', () => {
    const existing = Array.from({ length: 51 }, (_, i) => `旧物${i}`).join('\n');
    const p = planShopFill(existing, ['新物A']);
    expect(p.next).toBe(existing);
    expect(p.capacityFull).toBe(true);
    expect(p.added).toBe(0);
  });
});

describe('E3 身份整体处理', () => {
  it('星空码有效：三字段全取 payload 值（缺的留空，不混入既有行/存档）', () => {
    const owner = buildVegetableOwner({ starCode: 'ab12cd34', nickname: '', uid: '' });
    expect(owner).toEqual({ starCode: 'AB12CD34', authorName: '', gameUid: '' });
  });
  it('星空码无效 → 全空，禁止跨玩家混拼', () => {
    const owner = buildVegetableOwner({ starCode: '不是码', nickname: '张三', uid: '123456789' });
    expect(owner).toEqual({ starCode: '', authorName: '', gameUid: '' });
  });
  it('完整身份原样带出（昵称截 15 字）', () => {
    const owner = buildVegetableOwner({ starCode: 'AB12CD34', nickname: '一二三四五六七八九十一二三四五六', uid: '100000001' });
    expect(owner).toEqual({ starCode: 'AB12CD34', authorName: '一二三四五六七八九十一二三四五', gameUid: '100000001' });
  });
});

describe('F1 身份整体化与跨玩家保护', () => {
  const cur = { starCode: 'AAAAAAAA1', authorName: '甲', authorUid: '111111111' };
  it('甲身份 + 乙分享图 → 原身份保留并报 conflict', () => {
    const r = resolveIdentityFill(cur, { starCode: 'BBBBBBBB2', uid: '222222222', nickname: '乙' });
    expect(r.conflict).toBe(true);
    expect(r.changed).toBe(false);
    expect(r.next).toBe(cur);
  });
  it('空星空码但已有甲昵称 + 乙分享图 → 报 conflict，不跨玩家混拼', () => {
    const onlyName = { starCode: '', authorName: '甲', authorUid: '' };
    const r = resolveIdentityFill(onlyName, { starCode: 'BBBB2222', uid: '222222222', nickname: '乙' });
    expect(r.conflict).toBe(true);
    expect(r.changed).toBe(false);
    expect(r.next).toBe(onlyName);
  });
  it('空星空码但已有甲 UID + 乙分享图 → 报 conflict，不跨玩家混拼', () => {
    const onlyUid = { starCode: '', authorName: '', authorUid: '111111111' };
    const r = resolveIdentityFill(onlyUid, { starCode: 'BBBB2222', uid: '222222222', nickname: '乙' });
    expect(r.conflict).toBe(true);
    expect(r.changed).toBe(false);
    expect(r.next).toBe(onlyUid);
  });
  it('空星空码且仅有甲昵称，分享图缺昵称无法确认同一玩家 → 报 conflict', () => {
    const onlyName = { starCode: '', authorName: '甲', authorUid: '' };
    const r = resolveIdentityFill(onlyName, { starCode: 'BBBB2222', uid: '222222222', nickname: '' });
    expect(r.conflict).toBe(true);
    expect(r.changed).toBe(false);
    expect(r.next).toBe(onlyName);
  });
  it('同星空码但存在不同非空 UID → 报 conflict，不改写', () => {
    const sameCodeDiffUid = { starCode: 'AB12CD34', authorName: '', authorUid: '111111111' };
    const r = resolveIdentityFill(sameCodeDiffUid, { starCode: 'AB12CD34', uid: '222222222', nickname: '乙' });
    expect(r.conflict).toBe(true);
    expect(r.changed).toBe(false);
    expect(r.next).toBe(sameCodeDiffUid);
  });
  it('同星空码但存在不同非空昵称 → 报 conflict，不改写', () => {
    const sameCodeDiffName = { starCode: 'AB12CD34', authorName: '甲', authorUid: '' };
    const r = resolveIdentityFill(sameCodeDiffName, { starCode: 'AB12CD34', uid: '100000001', nickname: '乙' });
    expect(r.conflict).toBe(true);
    expect(r.changed).toBe(false);
    expect(r.next).toBe(sameCodeDiffName);
  });
  it('三字段全空 → 整体补全', () => {
    const r = resolveIdentityFill({ starCode: '', authorName: '', authorUid: '' }, { starCode: 'ab12cd34', uid: '100000001', nickname: '示例昵称' });
    expect(r).toEqual({ next: { starCode: 'AB12CD34', authorName: '示例昵称', authorUid: '100000001' }, changed: true, conflict: false });
  });
  it('同星空码空位补全（无冲突）', () => {
    const r = resolveIdentityFill({ starCode: 'AB12CD34', authorName: '', authorUid: '' }, { starCode: 'ab12cd34', uid: '100000001', nickname: '示例昵称' });
    expect(r).toEqual({ next: { starCode: 'AB12CD34', authorName: '示例昵称', authorUid: '100000001' }, changed: true, conflict: false });
  });
  it('空星空码但 UID 一致且无冲突 → 确认同玩家并补全空位', () => {
    const r = resolveIdentityFill({ starCode: '', authorName: '', authorUid: '100000001' }, { starCode: 'ab12cd34', uid: '100000001', nickname: '示例昵称' });
    expect(r).toEqual({ next: { starCode: 'AB12CD34', authorName: '示例昵称', authorUid: '100000001' }, changed: true, conflict: false });
  });
  it('payload 星空码无效 → 整体不动', () => {
    const r = resolveIdentityFill({ starCode: '', authorName: '', authorUid: '' }, { starCode: '短', uid: '123', nickname: '丙' });
    expect(r.changed).toBe(false);
    expect(r.conflict).toBe(false);
  });
  it('已有同码身份 → 不重复改写', () => {
    const same = { starCode: 'AB12CD34', authorName: '示例昵称', authorUid: '100000001' };
    const r = resolveIdentityFill(same, { starCode: 'AB12CD34', uid: '100000001', nickname: '示例昵称' });
    expect(r.changed).toBe(false);
    expect(r.conflict).toBe(false);
  });
});

describe('D1 表单代次失效', () => {
  it('代次前进 → 在途识别判 stale；未变则有效', () => {
    expect(isStaleRequest(3, 4)).toBe(true);
    expect(isStaleRequest(3, 3)).toBe(false);
    let gen = 0;
    const captured = gen;
    gen += 1;
    expect(isStaleRequest(captured, gen)).toBe(true);
  });
});

describe('D4 capacity 提示文案键', () => {
  it('六语言 capacityFullShop/capacityFullVeg 齐备且旧 capacityFull 已移除', async () => {
    for (const loc of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'vi-VN']) {
      const mod = await import(`../src/i18n/locales/${loc}`);
      const mi = (mod.default as { aggregator: { marketImage: Record<string, string> } }).aggregator.marketImage;
      expect(mi.capacityFullShop, loc).toBeTruthy();
      expect(mi.capacityFullVeg, loc).toBeTruthy();
      expect(mi.capacityFull, loc).toBeUndefined();
    }
  });
});

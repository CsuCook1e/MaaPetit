import { describe, expect, it } from 'vitest';
import {
  MARKET_IMPORT_CN_REGION, MARKET_IMPORT_SOURCE, MARKET_IMPORT_VERSION,
  parseMarketImportPayload, shopNamesFromPayload, vegetableRowsFromPayload, mergeShopNames,
  type MarketImportPayload,
} from '@/services/marketImport';

const makePayload = (over: Partial<MarketImportPayload> = {}): MarketImportPayload => ({
  source: MARKET_IMPORT_SOURCE, version: MARKET_IMPORT_VERSION,
  captured_at: 1798419265269, region: MARKET_IMPORT_CN_REGION, timezone: 8,
  identity: { starCode: 'AB12CD34', uid: '100000001', nickname: '示例昵称' },
  shop: { refresh_end_at: 1798495200000, next_refresh_at: 1798495200000, items: [{ id: '', name: '蓝伶恐龙睡衣' }] },
  vegetables: { refresh_end_at: 0, next_refresh_at: 0, items: [] },
  ...over,
});

describe('shopNamesFromPayload', () => {
  it('合法通过、超 15 字拒收、去重', () => {
    const p = makePayload({ shop: { refresh_end_at: 0, next_refresh_at: 0, items: [
      { id: '', name: '蓝伶恐龙睡衣' },
      { id: '', name: '塔法创想礼盒·二' },
      { id: '', name: '一二三四五六七八九十一二三四五六' },
    ] } });
    const r = shopNamesFromPayload(p);
    expect(r.names).toEqual(['蓝伶恐龙睡衣', '塔法创想礼盒·二']);
    expect(r.rejected).toEqual(['一二三四五六七八九十一二三四五六']);
  });
  it('合并商品名总长超过 15 字时先拆分去重再逐件校验长度', () => {
    const p = makePayload({ shop: { refresh_end_at: 0, next_refresh_at: 0, items: [
      { id: '', name: '塔法创想礼盒·二,白色蝴蝶结发箍' },
      { id: '', name: '白色蝴蝶结发箍，一二三四五六七八九十一二三四五六' },
    ] } });
    const r = shopNamesFromPayload(p);
    expect(r.names).toEqual(['塔法创想礼盒·二', '白色蝴蝶结发箍']);
    expect(r.rejected).toEqual(['一二三四五六七八九十一二三四五六']);
  });
});

describe('vegetableRowsFromPayload', () => {
  it('合法通过，未知作物与越界价格拒收', () => {
    const p = makePayload({ vegetables: { refresh_end_at: 0, next_refresh_at: 0, items: [
      { id: '', crop: '水稻', price: 9 },
      { id: '', crop: '水稻', price: 999 },
      { id: '', crop: '神秘瓜', price: 10 },
    ] } });
    const r = vegetableRowsFromPayload(p);
    expect(r.rows).toEqual([{ cropName: '水稻', price: '9', pct: undefined }]);
    expect(r.rejected).toEqual([
      { crop: '水稻', reason: 'price_out_of_range' },
      { crop: '神秘瓜', reason: 'unknown_crop' },
    ]);
  });
});

describe('parseMarketImportPayload + mergeShopNames (helper 级回归)', () => {
  it('图像管线产出的 schema v1 payload 能通过内核且原样取回', () => {
    const r = parseMarketImportPayload(JSON.stringify(makePayload()));
    expect(r.issues).toEqual([]);
    expect(r.payload?.shop.items.map(i => i.name)).toEqual(['蓝伶恐龙睡衣']);
  });
  it('mergeShopNames 去重计数', () => {
    const r = mergeShopNames('蓝伶恐龙睡衣', ['蓝伶恐龙睡衣', '新商品']);
    expect(r).toEqual({ next: '蓝伶恐龙睡衣\n新商品', added: 1, duplicates: 1 });
  });
});

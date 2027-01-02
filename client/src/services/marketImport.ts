/**
 * Market share data import kernel (schema v1).
 *
 * Ported from MP-001's clipboard bridge kernel with identical validation
 * semantics; the data source is now the parsed result of an uploaded market
 * share picture instead of a clipboard JSON string.
 */
import { CROP_PRICE_RANGES, isValidCropPrice } from '@/catalog/listing';
import { splitShopItemNames } from '@/utils/shopItemNames';

export const MARKET_IMPORT_SOURCE = 'hyg_wet_market';
export const MARKET_IMPORT_VERSION = 1;
export const MARKET_IMPORT_CN_REGION = 'prod_gf_cn';
const MAX_RAW_LENGTH = 200_000;
export const MARKET_IMPORT_MAX_ITEMS = 50;
export const MARKET_IMPORT_MAX_NAME_LENGTH = 15;

export interface MarketImportIdentity { starCode: string; uid: string; nickname: string }
export interface MarketImportShopItem { id: string; name: string; categoryL1?: number }
export interface MarketImportVegItem { id: string; crop: string; price: number; pct?: number }
export interface MarketImportSection<T> { refresh_end_at: number; next_refresh_at: number; items: T[] }
export interface MarketImportPayload {
  source: string;
  version: number;
  captured_at: number;
  region: string;
  timezone: number;
  identity: MarketImportIdentity;
  shop: MarketImportSection<MarketImportShopItem>;
  vegetables: MarketImportSection<MarketImportVegItem>;
}
export type MarketImportIssueCode =
  | 'invalid_json' | 'too_large' | 'unsupported_source' | 'unsupported_version' | 'unsupported_region' | 'empty_data' | 'truncated';
export interface MarketImportIssue { code: MarketImportIssueCode; detail?: string }
export interface MarketImportParseResult { payload: MarketImportPayload | null; issues: MarketImportIssue[] }
export interface MarketImportVegRow { cropName: string; price: string; pct?: number }

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const asString = (v: unknown): string => (typeof v === 'string' ? v : '');
const asNumber = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function parseMarketImportPayload(raw: string): MarketImportParseResult {
  if (raw.length > MAX_RAW_LENGTH) return { payload: null, issues: [{ code: 'too_large' }] };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { payload: null, issues: [{ code: 'invalid_json' }] }; }
  const r = asRecord(parsed);
  if (!r) return { payload: null, issues: [{ code: 'invalid_json' }] };
  if (r.source !== MARKET_IMPORT_SOURCE) return { payload: null, issues: [{ code: 'unsupported_source' }] };
  if (r.version !== MARKET_IMPORT_VERSION) return { payload: null, issues: [{ code: 'unsupported_version' }] };
  if (r.region !== MARKET_IMPORT_CN_REGION) return { payload: null, issues: [{ code: 'unsupported_region' }] };
  const issues: MarketImportIssue[] = [];
  const readSection = <T>(key: string, mapItem: (o: Record<string, unknown>) => T | null): MarketImportSection<T> => {
    const sec = asRecord(r[key]);
    const arr = sec && Array.isArray(sec.items) ? sec.items : [];
    if (arr.length > MARKET_IMPORT_MAX_ITEMS) issues.push({ code: 'truncated', detail: key });
    const items = arr.slice(0, MARKET_IMPORT_MAX_ITEMS)
      .map(asRecord)
      .filter((x): x is Record<string, unknown> => x !== null)
      .map(mapItem)
      .filter((x): x is T => x !== null);
    return { refresh_end_at: sec ? asNumber(sec.refresh_end_at) : 0, next_refresh_at: sec ? asNumber(sec.next_refresh_at) : 0, items };
  };
  const shop = readSection<MarketImportShopItem>('shop', o => {
    const name = asString(o.name).trim();
    if (!name) return null;
    return { id: asString(o.id), name, categoryL1: typeof o.categoryL1 === 'number' ? o.categoryL1 : undefined };
  });
  const vegetables = readSection<MarketImportVegItem>('vegetables', o => {
    const crop = asString(o.crop).trim();
    const price = asNumber(o.price);
    if (!crop || price <= 0) return null;
    const pct = typeof o.pct === 'number' && Number.isFinite(o.pct) ? o.pct : undefined;
    return { id: asString(o.id), crop, price, pct };
  });
  if (shop.items.length === 0 && vegetables.items.length === 0) {
    return { payload: null, issues: [...issues, { code: 'empty_data' }] };
  }
  const idr = asRecord(r.identity);
  const payload: MarketImportPayload = {
    source: MARKET_IMPORT_SOURCE,
    version: MARKET_IMPORT_VERSION,
    captured_at: asNumber(r.captured_at),
    region: asString(r.region),
    timezone: asNumber(r.timezone),
    identity: {
      starCode: idr ? asString(idr.starCode) : '',
      uid: idr ? asString(idr.uid) : '',
      nickname: idr ? asString(idr.nickname) : '',
    },
    shop,
    vegetables,
  };
  return { payload, issues };
}

export function normalizeShopCandidates(rawNames: readonly string[]): { names: string[]; rejected: string[] } {
  const names: string[] = [];
  const rejected: string[] = [];
  for (const name of splitShopItemNames(rawNames.join('\n'))) {
    if (Array.from(name).length > MARKET_IMPORT_MAX_NAME_LENGTH) { rejected.push(name); continue; }
    names.push(name);
  }
  return { names, rejected };
}

export function shopNamesFromPayload(payload: MarketImportPayload): { names: string[]; rejected: string[] } {
  return normalizeShopCandidates(payload.shop.items.map(item => item.name));
}

export function vegetableRowsFromPayload(payload: MarketImportPayload): {
  rows: MarketImportVegRow[];
  rejected: { crop: string; reason: 'unknown_crop' | 'price_out_of_range' }[];
} {
  const rows: MarketImportVegRow[] = [];
  const rejected: { crop: string; reason: 'unknown_crop' | 'price_out_of_range' }[] = [];
  for (const item of payload.vegetables.items) {
    if (!Object.prototype.hasOwnProperty.call(CROP_PRICE_RANGES, item.crop)) {
      rejected.push({ crop: item.crop, reason: 'unknown_crop' }); continue;
    }
    if (!isValidCropPrice(item.crop, item.price)) {
      rejected.push({ crop: item.crop, reason: 'price_out_of_range' }); continue;
    }
    rows.push({ cropName: item.crop, price: String(item.price), pct: item.pct });
  }
  return { rows, rejected };
}

// 直接复用 aggregatorService.splitShopItemNames 的拆分与去重口径
export function mergeShopNames(existingRaw: string, incoming: readonly string[]): { next: string; added: number; duplicates: number } {
  const merged = [...splitShopItemNames(existingRaw)];
  let added = 0;
  let duplicates = 0;
  for (const name of incoming) {
    if (merged.includes(name)) { duplicates += 1; continue; }
    merged.push(name);
    added += 1;
  }
  return { next: merged.join('\n'), added, duplicates };
}

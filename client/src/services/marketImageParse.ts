/**
 * Turn raw OCR boxes from an uploaded market share picture into a validated
 * schema-v1 import payload. Pure functions only (unit-testable); the Rust side
 * stays rule-free and the React side stays parse-free.
 *
 * Strategy (prototype-validated): full-image OCR locates the slots, then
 * per-slot ROIs refine small glyphs missed at full scale.
 */
import {
  MARKET_IMPORT_CN_REGION,
  MARKET_IMPORT_SOURCE,
  MARKET_IMPORT_VERSION,
  parseMarketImportPayload,
  type MarketImportPayload,
} from './marketImport';
import { CROP_PRICE_RANGES } from '@/catalog/listing';
import { isValidStarCode, normalizeStarCode } from '@/catalog/starCode';
// isValidGameUid is the publish-side single source for UID shape (exactly 9 digits).
import { isValidGameUid } from '@/utils/uid';

export interface OcrBoxDto {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
}
export type MarketImageChannel = 'shop' | 'vegetable_price';
export type MarketImageIssueCode =
  | 'not_market_image' | 'type_mismatch' | 'no_data' | 'expired' | 'uid_invalid'
  | 'invalid_json' | 'too_large' | 'unsupported_source' | 'unsupported_version'
  | 'unsupported_region' | 'empty_data' | 'truncated';
export interface MarketImageIssue { code: MarketImageIssueCode; detail?: string }
export interface MarketImageParseResult { payload: MarketImportPayload | null; issues: MarketImageIssue[] }

const MIN_SCORE = 0.6;
const SLOT_GAP = 120;
const LEFT_BAND = 0.47;
const RIGHT_BAND = 0.60;
const TITLES: Record<MarketImageChannel, string> = {
  vegetable_price: '今日菜市',
  shop: '格连商店',
};
// '空码' is intentionally absent: it would also match the 星空码 label box.
// 随心挑/好价钱 belong to the official share footer even when its first
// (扫码) line is missed by OCR and cannot act as the footer anchor.
const NOISE_WORDS = ['二维码', '扫码', '前往游戏', '拜访我家', '好星友市集', '布谷地', '随心挑', '好价钱'];
const DEADLINE_RE = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})前/;
const UID_RE = /^uid:\s*(\d+)$/i;
const STAR_RE = /^星空码:\s*([A-Z0-9]{8})$/i;
// Identity-shaped texts that must never be mistaken for body item/crop boxes.
const isIdentityLabel = (text: string): boolean =>
  UID_RE.test(text) || STAR_RE.test(text) || DEADLINE_RE.test(text) || text.includes('星空码') || /uid/i.test(text);

// Anything below this severity set still yields a payload.
const HINT_CODES: ReadonlySet<MarketImageIssueCode> = new Set(['truncated', 'uid_invalid']);
export const isFatalMarketImageIssue = (code: MarketImageIssueCode): boolean => !HINT_CODES.has(code);

/**
 * Gate for spending the second (per-slot refinement) OCR pass: only template
 * mismatches abort early. Missing-data fatals from the full pass are exactly
 * what refinement recovers, so they must not skip it.
 */
export const shouldRunRefinement = (issues: readonly MarketImageIssue[]): boolean =>
  !issues.some(i => i.code === 'not_market_image' || i.code === 'type_mismatch' || i.code === 'expired');

/** True when the form was reset/closed/published while a recognition was in flight. */
export const isStaleRequest = (startGen: number, currentGen: number): boolean => startGen !== currentGen;

const norm = (raw: string): string =>
  raw.replace(/：/g, ':').replace(/[•･・]/g, '·').trim();

const isFiniteBox = (b: OcrBoxDto): boolean =>
  [b.x, b.y, b.w, b.h].every(Number.isFinite);

/**
 * Normalize once: drop low-confidence / malformed / noise boxes, and cut everything
 * from the share-footer block ("扫码访问…", its wrapped continuation lines included)
 * off the result so re-running this over its own output stays idempotent.
 */
function prepareBoxes(full: OcrBoxDto[]): OcrBoxDto[] {
  let footerTop = Infinity;
  const boxes: OcrBoxDto[] = [];
  for (const b of full) {
    if (typeof b.text !== 'string' || !(Number(b.score) >= MIN_SCORE) || !isFiniteBox(b)) continue;
    const text = norm(b.text);
    if (!text) continue;
    // The footer line "扫码访问好星友市集…" itself matches noise words, so the
    // cut-off must be read before those boxes are dropped.
    if (text.includes('扫码')) footerTop = Math.min(footerTop, b.y);
    if (NOISE_WORDS.some(w => text.includes(w))) continue;
    boxes.push({ ...b, text });
  }
  return boxes.filter(b => b.y < footerTop - 20);
}

export interface MarketImageHeader {
  title: string | null;
  nickname: string;
  uid: string;
  uidInvalid: boolean;
  starCode: string;
  deadlineMs: number;
  deadlineBoxBottom: number;
  headerBottom: number;
  anchorCount: number;
  headerBoxes: Set<OcrBoxDto>;
}

/** One shared header parser for both picture kinds (identity / title / deadline). */
export function parseMarketHeader(boxes: OcrBoxDto[]): MarketImageHeader {
  const titleBox = boxes.find(b => b.text.includes(TITLES.shop) || b.text.includes(TITLES.vegetable_price));
  const deadlineBox = boxes.find(b => DEADLINE_RE.test(b.text));
  const header = boxes.filter(b => !deadlineBox || b.y <= deadlineBox.y + deadlineBox.h);
  const uidBox = header.find(b => UID_RE.test(b.text));
  const starBox = header.find(b => STAR_RE.test(b.text));
  // Nickname candidates are spatially confined to the identity block above the
  // uid/star lines; otherwise a tall body box (e.g. 水稻) is misread as the
  // nickname when the deadline line is missing, and its bottom pushes bodyTop.
  const idBoxes = [uidBox, starBox].filter((b): b is OcrBoxDto => !!b);
  const idTop = idBoxes.length ? Math.min(...idBoxes.map(b => b.y)) : 0;
  const idLeft = idBoxes.length ? Math.min(...idBoxes.map(b => b.x)) : 0;
  const idRight = idBoxes.length ? Math.max(...idBoxes.map(b => b.x + b.w)) : 0;
  const titleBottom = titleBox ? titleBox.y + titleBox.h : 0;
  let nickname = '';
  let nicknameBox: OcrBoxDto | null = null;
  let bestH = 0;
  for (const b of header) {
    if (b === titleBox || b === uidBox || b === starBox || b === deadlineBox) continue;
    if (!/\p{Script=Han}/u.test(b.text)) continue;
    if (idBoxes.length) {
      if (b.y >= idTop) continue;
      const cx = b.x + b.w / 2;
      if (Math.abs(cx - (idLeft + idRight) / 2) > (idRight - idLeft) * 0.75) continue;
    } else if (!titleBox || b.y > titleBottom + titleBox.h * 2) {
      continue;
    }
    if (b.h > bestH) { bestH = b.h; nickname = b.text; nicknameBox = b; }
  }
  const deadlineMatch = deadlineBox ? deadlineBox.text.match(DEADLINE_RE) : null;
  const deadlineMs = deadlineMatch ? Date.parse(`${deadlineMatch[1].replace(' ', 'T')}+08:00`) : 0;
  const uidDigits = uidBox ? uidBox.text.match(UID_RE)?.[1] ?? '' : '';
  return {
    title: titleBox ? (titleBox.text.includes(TITLES.shop) ? TITLES.shop : TITLES.vegetable_price) : null,
    nickname,
    uid: uidDigits && isValidGameUid(uidDigits) ? uidDigits : '',
    uidInvalid: uidDigits !== '' && !isValidGameUid(uidDigits),
    starCode: starBox ? normalizeStarCode(starBox.text.match(STAR_RE)?.[1] ?? '') : '',
    deadlineMs: Number.isFinite(deadlineMs) ? deadlineMs : 0,
    deadlineBoxBottom: deadlineBox ? deadlineBox.y + deadlineBox.h : 0,
    headerBottom: [titleBox, uidBox, starBox, deadlineBox, nicknameBox].reduce((acc, b) => Math.max(acc, b ? b.y + b.h : 0), 0),
    anchorCount: [uidBox, starBox, deadlineBox].filter(Boolean).length,
    headerBoxes: new Set([titleBox, uidBox, starBox, deadlineBox, nicknameBox].filter((b): b is OcrBoxDto => !!b)),
  };
}

/**
 * Body region: starts below both the deadline line and the lowest claimed header
 * box, and claimed boxes are also excluded by reference — title / uid / star code
 * / nickname can never enter body candidates even when the deadline is missing.
 */
function bodyBoxes(boxes: OcrBoxDto[], header: MarketImageHeader): OcrBoxDto[] {
  const top = Math.max(header.deadlineBoxBottom, header.headerBottom);
  return boxes.filter(b => b.y >= top && !header.headerBoxes.has(b) && !isIdentityLabel(b.text));
}

export interface GridSlot { col: 'L' | 'R'; boxes: OcrBoxDto[]; name: string }

/** Two x-column bands + y-gap grouping; vertical fragments join into one name. */
export function groupShopSlots(body: OcrBoxDto[], width: number): GridSlot[] {
  const left: OcrBoxDto[] = [];
  const right: OcrBoxDto[] = [];
  for (const b of body) {
    const cx = b.x + b.w / 2;
    if (cx < width * LEFT_BAND) left.push(b);
    else if (cx > width * RIGHT_BAND) right.push(b);
  }
  const slots: GridSlot[] = [];
  // Row/wrap spacing scales with picture width (probe baseline: 1500px → 120px).
  const gapPx = Math.max(60, SLOT_GAP * (width / 1500));
  for (const [colName, col] of [['L', left], ['R', right]] as const) {
    col.sort((a, b) => a.y - b.y);
    let cur: OcrBoxDto[] = [];
    let lastBottom: number | null = null;
    for (const b of col) {
      if (lastBottom !== null && b.y - lastBottom > gapPx && cur.length) {
        slots.push({ col: colName, boxes: cur, name: cur.map(x => x.text).join('') });
        cur = [];
      }
      cur.push(b);
      lastBottom = b.y + b.h;
    }
    if (cur.length) slots.push({ col: colName, boxes: cur, name: cur.map(x => x.text).join('') });
  }
  // Single-glyph slots are OCR strays (e.g. a dash under the last card): keeping them
  // would shift slot/ROI alignment and duplicate the neighboring item.
  return slots.filter(s => Array.from(s.name).length >= 2);
}

export interface VegRow { crop: string; price: number | null; box: OcrBoxDto }

/** Crop names matched against CROP_PRICE_RANGES; price = nearest integer box right of the name on the same line. */
export function parseVegRows(body: OcrBoxDto[]): VegRow[] {
  const crops = body
    .filter(b => Object.prototype.hasOwnProperty.call(CROP_PRICE_RANGES, b.text))
    .sort((a, b) => a.y - b.y);
  const digits = body.filter(b => /^\d+$/.test(b.text));
  return crops.map(c => {
    const cy = c.y + c.h / 2;
    const tol = Math.max(c.h / 2, 12);
    let best: OcrBoxDto | null = null;
    for (const d of digits) {
      if (d.x + d.w / 2 <= c.x + c.w / 2) continue;
      if (Math.abs(d.y + d.h / 2 - cy) > tol) continue;
      if (!best || d.x < best.x) best = d;
    }
    return { crop: c.text, price: best ? Number(best.text) : null, box: c };
  });
}

/**
 * Refine ROIs, aligned with the slot order produced by the parsers:
 * veg = tight price band per crop row (excludes the coin icon);
 * shop = slot bounding box padded (top 25 / bottom 90 / sides 25, prototype-validated).
 */
export function computeSlotRois(
  full: OcrBoxDto[],
  channel: MarketImageChannel,
  width: number,
): [number, number, number, number][] {
  const boxes = prepareBoxes(full);
  const header = parseMarketHeader(boxes);
  const body = bodyBoxes(boxes, header);
  if (channel === 'vegetable_price') {
    return parseVegRows(body).map(r => [
      Math.round(width * 0.787),
      Math.max(0, r.box.y - 15),
      Math.round(width * 0.16),
      r.box.h + 50,
    ]);
  }
  return groupShopSlots(body, width).map(s => {
    const x0 = Math.min(...s.boxes.map(b => b.x)) - 25;
    const x1 = Math.max(...s.boxes.map(b => b.x + b.w)) + 25;
    const y0 = Math.min(...s.boxes.map(b => b.y)) - 25;
    const y1 = Math.max(...s.boxes.map(b => b.y + b.h)) + 90;
    return [Math.max(0, x0), Math.max(0, y0), x1 - Math.max(0, x0), y1 - Math.max(0, y0)];
  });
}

/** Slot ROI results replace full-image boxes falling inside the same ROI (center test). */
export function refineWithSlots(
  full: OcrBoxDto[],
  slots: OcrBoxDto[][],
  rois: [number, number, number, number][],
): OcrBoxDto[] {
  const active = slots.map((s, i) => ({ s, roi: rois[i] })).filter(x => x.s.length > 0 && x.roi);
  if (!active.length) return full;
  const inRoi = (b: OcrBoxDto, [rx, ry, rw, rh]: [number, number, number, number]) => {
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    return cx >= rx && cx <= rx + rw && cy >= ry && cy <= ry + rh;
  };
  const kept = full.filter(b => !active.some(a => inRoi(b, a.roi)));
  return [...kept, ...active.flatMap(a => a.s)];
}

/**
 * Hit-test for drop targets: true when the point's element sits inside the
 * dialog input area marked by Forms (`data-market-drop`). Pure + DOM-free so
 * elementFromPoint results can be injected from tests.
 */
export function isMarketDropTarget(el: { closest: (selector: string) => unknown } | null, channel: MarketImageChannel): boolean {
  return el !== null && el.closest(`[data-market-drop="${channel}"]`) != null;
}

export function parseMarketImage(
  full: OcrBoxDto[],
  slots: OcrBoxDto[][],
  channel: MarketImageChannel,
  width: number,
  now = Date.now(),
): MarketImageParseResult {
  let boxes = prepareBoxes(full);
  if (slots.length) {
    boxes = prepareBoxes(refineWithSlots(boxes, slots, computeSlotRois(boxes, channel, width)));
  }
  const header = parseMarketHeader(boxes);
  const issues: MarketImageIssue[] = [];
  if (!header.title) return { payload: null, issues: [{ code: 'not_market_image' }] };
  if (header.title !== TITLES[channel]) return { payload: null, issues: [{ code: 'type_mismatch' }] };
  // Structural gate: a title line alone is not enough — an official share
  // picture must also carry at least one identity/deadline anchor.
  if (header.anchorCount === 0) return { payload: null, issues: [{ code: 'not_market_image' }] };
  const body = bodyBoxes(boxes, header);

  let names: string[] = [];
  let rows: { crop: string; price: number }[] = [];
  if (channel === 'shop') {
    const slotsGrouped = groupShopSlots(body, width);
    // Positive two-column evidence: each side needs >=2 CJK slots and at least
    // one left/right pair on the same text row; single-column promo text fails.
    const cjk = (slot: GridSlot) => /\p{Script=Han}/u.test(slot.name);
    const leftSlots = slotsGrouped.filter(s => s.col === 'L' && cjk(s));
    const rightSlots = slotsGrouped.filter(s => s.col === 'R' && cjk(s));
    const rowTol = Math.max(60, SLOT_GAP * (width / 1500));
    const aligned = leftSlots.some(l => rightSlots.some(r => Math.abs(l.boxes[0].y - r.boxes[0].y) < rowTol));
    if (leftSlots.length < 2 || rightSlots.length < 2 || !aligned) return { payload: null, issues: [{ code: 'not_market_image' }] };
    names = slotsGrouped.map(s => s.name).filter(Boolean);
  } else {
    const vegRows = parseVegRows(body);
    if (vegRows.length === 0) return { payload: null, issues: [{ code: 'not_market_image' }] };
    rows = vegRows
      .filter(r => r.price !== null && r.price > 0)
      .map(r => ({ crop: r.crop, price: r.price as number }));
  }
  if (!names.length && !rows.length) return { payload: null, issues: [{ code: 'no_data' }] };

  const section = { refresh_end_at: header.deadlineMs, next_refresh_at: header.deadlineMs };
  const empty = { refresh_end_at: 0, next_refresh_at: 0, items: [] };
  const payload: MarketImportPayload = {
    source: MARKET_IMPORT_SOURCE,
    version: MARKET_IMPORT_VERSION,
    captured_at: now,
    region: MARKET_IMPORT_CN_REGION,
    timezone: 8,
    identity: {
      starCode: header.starCode && isValidStarCode(header.starCode) ? header.starCode : '',
      uid: header.uid,
      nickname: header.nickname,
    },
    shop: channel === 'shop' ? { ...section, items: names.map(name => ({ id: '', name })) } : empty,
    vegetables: channel === 'vegetable_price' ? { ...section, items: rows.map(r => ({ id: '', ...r })) } : empty,
  };
  // Single validation source: feed the constructed payload through the kernel.
  const validated = parseMarketImportPayload(JSON.stringify(payload));
  if (!validated.payload) {
    return { payload: null, issues: [...issues, ...validated.issues] };
  }
  // An expired picture is rejected outright (fresh data must be shared again).
  if (header.deadlineMs > 0 && header.deadlineMs < now) {
    return { payload: null, issues: [...issues, ...validated.issues, { code: 'expired' }] };
  }
  if (header.uidInvalid) issues.push({ code: 'uid_invalid' });
  return { payload: validated.payload, issues: [...issues, ...validated.issues] };
}

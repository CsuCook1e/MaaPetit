import { afterEach, describe, expect, it, vi } from 'vitest';
import { isValidGameUid } from '@/utils/uid';
import { buildPublishDraftIfDirty, hasUnsavedPublishDraft } from '@/records/aggregator/publishDrafts';
import { keepPublishDraft, savedPublishDraft } from '@/records/aggregator/store';
import { validateIdentityInput, validateVegetableRows } from '@/features/aggregator/formRules';
import type { AggregatorIdentity } from '@/records/aggregator';

const saved: AggregatorIdentity = { starCode: 'AB12CD34', authorName: '示例昵称', authorUid: '' };

function useStorage() {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('F3 UID 全入口防截断与草稿 8/9/10 位往返', () => {
  it('isValidGameUid 仅接受空串或严格 9 位数字', () => {
    expect(isValidGameUid('')).toBe(true);
    expect(isValidGameUid('123456789')).toBe(true);
    expect(isValidGameUid('12345678')).toBe(false);
    expect(isValidGameUid('1234567890')).toBe(false);
    expect(isValidGameUid('12345abc9')).toBe(false);
  });

  it.each([
    ['8 位编辑中草稿', '12345678', 'invalid_uid'],
    ['9 位合法 UID', '123456789', null],
    ['10 位粘贴超长 UID（不截断为 9 位）', '1234567890', 'invalid_uid'],
  ] as const)('shop 完整保存链路 buildPublishDraftIfDirty -> keepPublishDraft -> savedPublishDraft：%s', (_label, uid, expectedCode) => {
    useStorage();
    const form = { names: '', identity: { ...saved, authorUid: uid } };
    expect(hasUnsavedPublishDraft('shop', form, saved)).toBe(true);
    const draft = buildPublishDraftIfDirty('shop', form, saved);
    expect(draft?.channel === 'shop' && draft.identity?.authorUid).toBe(uid);
    keepPublishDraft('shop', draft);
    const restored = savedPublishDraft('shop');
    expect(restored?.channel === 'shop' && restored.identity?.authorUid).toBe(uid);
    const issue = validateIdentityInput({ starCode: saved.starCode, authorName: saved.authorName, authorUid: restored?.channel === 'shop' ? (restored.identity?.authorUid ?? '') : '' });
    expect(issue?.code ?? null).toBe(expectedCode);
  });

  it.each([
    ['8 位编辑中草稿', '12345678', 'invalid_uid'],
    ['9 位合法 UID', '123456789', null],
    ['10 位粘贴超长 UID（不截断为 9 位）', '1234567890', 'invalid_uid'],
  ] as const)('vegetable_price 完整保存链路 buildPublishDraftIfDirty -> keepPublishDraft -> savedPublishDraft：%s', (_label, uid, expectedCode) => {
    useStorage();
    const form = {
      vegetables: [{ starCode: saved.starCode, authorName: saved.authorName, gameUid: uid, cropName: '水稻', price: '9', note: '' }],
    };
    const draft = buildPublishDraftIfDirty('vegetable_price', form, saved);
    expect(draft?.channel === 'vegetable_price' && draft.vegetables[0].gameUid).toBe(uid);
    keepPublishDraft('vegetable_price', draft);
    const restored = savedPublishDraft('vegetable_price');
    expect(restored?.channel === 'vegetable_price' && restored.vegetables[0].gameUid).toBe(uid);
    const issue = restored?.channel === 'vegetable_price' ? validateVegetableRows(restored.vegetables) : null;
    expect(issue?.code ?? null).toBe(expectedCode);
  });

  it('超过 32 字符的异常 UID 按 32 字符上限裁剪，提交时仍由 validateIdentityInput 拦截', () => {
    useStorage();
    const oversize = '1'.repeat(40);
    const draft = buildPublishDraftIfDirty('shop', { names: '商品甲', identity: { ...saved, authorUid: oversize } }, saved);
    keepPublishDraft('shop', draft);
    const restored = savedPublishDraft('shop');
    const uid = restored?.channel === 'shop' ? (restored.identity?.authorUid ?? '') : '';
    expect(uid).toBe('1'.repeat(32));
    expect(validateIdentityInput({ starCode: saved.starCode, authorName: saved.authorName, authorUid: uid })?.code).toBe('invalid_uid');
  });
});

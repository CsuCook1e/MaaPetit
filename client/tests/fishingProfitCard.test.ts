import React, { createElement, useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FishingProfitCard } from '@/components/FishingProfitCard';
import i18n from '@/i18n';
import {
  DEFAULT_FISHING_PROFIT_SETTINGS,
  estimateFishingProfit,
  type FishingProfitSettings,
} from '@/utils/fishingProfit';
import { WorkbenchEvent, makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';

const SAMPLE_ESTIMATE = estimateFishingProfit({
  fish: {
    草鱼: 2,
    鲫鱼: 2,
  },
  durationSecs: 1800,
});

describe('FishingProfitCard custom soup multiplier input', () => {
  let dom: ReturnType<typeof makeWorkbenchDom>;
  let root: Root | null = null;
  let updates: FishingProfitSettings[] = [];
  let setExternalSettings: ((next: FishingProfitSettings) => void) | null = null;

  beforeEach(async () => {
    dom = makeWorkbenchDom();
    updates = [];
    setExternalSettings = null;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', dom.document.defaultView);
    const { createRoot } = await import('react-dom/client');
    root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement);
  });

  afterEach(async () => {
    if (root) await React.act(async () => root!.unmount());
    root = null;
    vi.unstubAllGlobals();
  });

  const renderCard = async (initial: FishingProfitSettings = DEFAULT_FISHING_PROFIT_SETTINGS) => {
    function Harness() {
      const [settings, setSettings] = useState<FishingProfitSettings>(initial);
      setExternalSettings = setSettings;
      return createElement(FishingProfitCard, {
        title: 'Profit',
        estimate: SAMPLE_ESTIMATE,
        settings,
        onChangeSettings: (next) => {
          updates.push(next);
          setSettings(next);
        },
      });
    }

    await React.act(async () => root!.render(createElement(Harness)));
    const toggle = dom.document.body
      .elements('button')
      .find((btn) => btn.getAttribute('aria-expanded') === 'false')!;
    await React.act(async () => toggle.click());
  };

  const getCustomInput = (): WorkbenchElement =>
    dom.document.body
      .elements('input')
      .find((el) => el.getAttribute('aria-label') === i18n.t('stats.fishing.profitCard.customMultiplierAria'))!;

  const typeRaw = async (value: string) => {
    await React.act(async () => getCustomInput().input(value));
  };

  const blurInput = async () => {
    await React.act(async () => {
      getCustomInput().dispatchEvent(new WorkbenchEvent('focusout'));
    });
  };

  const pressEnter = async () => {
    await React.act(async () => {
      getCustomInput().dispatchEvent(new WorkbenchEvent('keydown', 'Enter'));
    });
  };

  it('uses text input with decimal inputMode and allows clearing without snapping to 1', async () => {
    await renderCard();
    const input = getCustomInput();
    expect((input as unknown as { type?: string }).type).toBe('text');
    expect(input.getAttribute('inputMode') ?? input.getAttribute('inputmode')).toBe('decimal');
    expect(input.value).toBe('1.2');

    await typeRaw('');
    expect(getCustomInput().value).toBe('');
    expect(updates).toEqual([]);
  });

  it('keeps intermediate decimal states while typing 2.5 and updates live for valid values', async () => {
    await renderCard();

    await typeRaw('');
    expect(getCustomInput().value).toBe('');
    expect(updates).toEqual([]);

    await typeRaw('2');
    expect(getCustomInput().value).toBe('2');
    expect(updates.at(-1)).toMatchObject({ soupTier: 'custom', customSoupMultiplier: 2 });

    await typeRaw('2.');
    expect(getCustomInput().value).toBe('2.');
    expect(updates).toHaveLength(1);

    await typeRaw('2.5');
    expect(getCustomInput().value).toBe('2.5');
    expect(updates.at(-1)).toMatchObject({ soupTier: 'custom', customSoupMultiplier: 2.5 });
  });

  it('does not clamp out-of-range values mid-typing and clamps them on blur or Enter', async () => {
    await renderCard();

    await typeRaw('0');
    expect(getCustomInput().value).toBe('0');
    await typeRaw('0.5');
    expect(getCustomInput().value).toBe('0.5');
    expect(updates).toEqual([]);

    await blurInput();
    expect(getCustomInput().value).toBe('1');
    expect(updates.at(-1)).toMatchObject({ soupTier: 'custom', customSoupMultiplier: 1 });

    await typeRaw('9');
    expect(getCustomInput().value).toBe('9');
    expect(updates).toHaveLength(1);

    await pressEnter();
    expect(getCustomInput().value).toBe('5');
    expect(updates.at(-1)).toMatchObject({ soupTier: 'custom', customSoupMultiplier: 5 });
  });

  it('restores the previous multiplier on empty or invalid blur/Enter and leaves preset tier untouched when unchanged', async () => {
    await renderCard();

    await blurInput();
    expect(getCustomInput().value).toBe('1.2');
    expect(updates).toEqual([]);

    await typeRaw('');
    await blurInput();
    expect(getCustomInput().value).toBe('1.2');
    expect(updates).toEqual([]);

    await typeRaw('abc');
    expect(getCustomInput().value).toBe('abc');
    await pressEnter();
    expect(getCustomInput().value).toBe('1.2');
    expect(updates).toEqual([]);
  });

  it('syncs draft when clicking a preset tier, clicking Reset, or receiving external prop updates', async () => {
    await renderCard();

    await typeRaw('2.5');
    expect(getCustomInput().value).toBe('2.5');

    const skilledButton = dom.document.body
      .elements('button')
      .find((btn) => btn.textContent.includes('1.15'))!;
    await React.act(async () => skilledButton.click());
    expect(getCustomInput().value).toBe('1.15');
    expect(updates.at(-1)).toMatchObject({ soupTier: 'skilled', customSoupMultiplier: 1.15 });

    await typeRaw('abc');
    expect(getCustomInput().value).toBe('abc');
    await React.act(async () => skilledButton.click());
    expect(getCustomInput().value).toBe('1.15');

    await typeRaw('3.4');
    expect(getCustomInput().value).toBe('3.4');
    const resetButton = dom.document.body
      .elements('button')
      .find((btn) => btn.textContent.includes(i18n.t('stats.fishing.profitCard.reset')))!;
    await React.act(async () => resetButton.click());
    expect(getCustomInput().value).toBe(String(DEFAULT_FISHING_PROFIT_SETTINGS.customSoupMultiplier));

    await typeRaw('');
    await React.act(async () => {
      setExternalSettings!({
        ...DEFAULT_FISHING_PROFIT_SETTINGS,
        soupTier: 'custom',
        customSoupMultiplier: 3.25,
      });
    });
    expect(getCustomInput().value).toBe('3.25');
  });
});

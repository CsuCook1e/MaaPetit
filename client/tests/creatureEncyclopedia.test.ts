import { describe, expect, it } from 'vitest';
import { creatures } from '@/catalog/handbookCreatures';
import {
  ENCYCLOPEDIA_ALLOWED_HOSTS,
  creatureEncyclopediaIds,
  resolveCreatureEncyclopedia,
} from '@/catalog/creatureEncyclopedia';

const SUPPORTED_LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'vi-VN'] as const;

describe('creatureEncyclopedia catalog', () => {
  it('aligns 1:1 with all 317 species in creatures.json', () => {
    const creatureIds = creatures.map((item) => item.id).sort();
    const mappedIds = [...creatureEncyclopediaIds].sort();
    expect(creatureIds).toHaveLength(317);
    expect(mappedIds).toEqual(creatureIds);
  });

  it('resolves valid allowlisted https URLs for every species across all 6 languages', () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const creature of creatures) {
        const resolved = resolveCreatureEncyclopedia(creature.id, locale);
        expect(resolved, `${creature.id} (${locale})`).not.toBeNull();
        const links = [resolved!.primary, ...resolved!.alternatives];
        const ids = new Set<string>();
        for (const link of links) {
          expect(ids.has(link.id), `duplicate link ${link.id} on ${creature.id}`).toBe(false);
          ids.add(link.id);
          expect(link.url.startsWith('https://'), link.url).toBe(true);
          const parsed = new URL(link.url);
          expect(parsed.protocol).toBe('https:');
          expect(ENCYCLOPEDIA_ALLOWED_HOSTS.has(parsed.hostname), `${parsed.hostname} (${link.url})`).toBe(true);
          if (locale !== 'zh-CN') {
            expect(link.requiresForeignNetwork, `${creature.id} (${locale})`).toBe(false);
          }
        }
      }
    }
  });

  it('splits zh-CN into 289 domestic no-VPN links (281 baidu + 8 kuaidong) and 28 foreign-only fallbacks', () => {
    let baidu = 0;
    let kuaidong = 0;
    let foreignOnly = 0;
    for (const creature of creatures) {
      const resolved = resolveCreatureEncyclopedia(creature.id, 'zh-CN')!;
      if (resolved.primary.source === 'baidu') {
        baidu++;
        expect(resolved.primary.requiresForeignNetwork).toBe(false);
      } else if (resolved.primary.source === 'kuaidong') {
        kuaidong++;
        expect(resolved.primary.requiresForeignNetwork).toBe(false);
      } else {
        foreignOnly++;
        expect(resolved.primary.requiresForeignNetwork).toBe(true);
      }
      for (const alt of resolved.alternatives) {
        expect(alt.requiresForeignNetwork).toBe(true);
      }
    }
    expect(baidu).toBe(281);
    expect(kuaidong).toBe(8);
    expect(foreignOnly).toBe(28);
  });

  it('preserves exact homonym disambiguation and alias mappings in zh-CN', () => {
    const beetle = resolveCreatureEncyclopedia('44052', 'zh-CN')!;
    expect(beetle.scientificName).toBe('Trypoxylus dichotomus');
    expect(beetle.primary).toEqual({
      id: 'baidu',
      source: 'baidu',
      title: '双叉犀金龟',
      url: 'https://baike.baidu.com/item/%E5%8F%8C%E5%8F%89%E7%8A%80%E9%87%91%E9%BE%9F/8712983',
      requiresForeignNetwork: false,
    });
    expect(beetle.alternatives.map((link) => link.id)).toEqual(['wiki:zh', 'inat']);

    const chinook = resolveCreatureEncyclopedia('41320', 'zh-CN')!;
    expect(chinook.primary.title).toBe('大鳞大麻哈鱼');
    expect(chinook.primary.url).toBe(
      'https://baike.baidu.com/item/%E5%A4%A7%E9%B3%9E%E5%A4%A7%E9%BA%BB%E5%93%88%E9%B1%BC/3291540',
    );

    const largeCroaker = resolveCreatureEncyclopedia('41262', 'zh-CN')!;
    expect(largeCroaker.primary.title).toBe('黄花鱼');
    expect(largeCroaker.primary.url).toBe(
      'https://baike.baidu.com/item/%E9%BB%84%E8%8A%B1%E9%B1%BC/3565445',
    );

    const smallCroaker = resolveCreatureEncyclopedia('41271', 'zh-CN')!;
    expect(smallCroaker.primary).toEqual({
      id: 'kuaidong',
      source: 'kuaidong',
      title: '小黄鱼',
      url: 'https://www.baike.com/wikiid/7166416394425204775',
      requiresForeignNetwork: false,
    });

    const anthias = resolveCreatureEncyclopedia('41264', 'zh-CN')!;
    expect(anthias.primary.title).toBe('侧带拟花鮨');
    expect(anthias.primary.url).toBe(
      `https://baike.baidu.com/item/${encodeURIComponent('侧带拟花鮨')}/1843285`,
    );
  });

  it('keeps verified taxonomy and disambiguation fixes for all 7 audited species', () => {
    const melo = resolveCreatureEncyclopedia('43075', 'zh-CN')!;
    expect(melo.scientificName).toBe('Melo melo');
    expect(melo.primary.url).toBe(`https://baike.baidu.com/item/${encodeURIComponent('椰子螺')}/1318763`);
    expect(melo.alternatives.map((l) => l.url)).toEqual([
      `https://zh.wikipedia.org/wiki/${encodeURIComponent('椰子涡螺')}`,
      'https://www.inaturalist.org/taxa/578436',
    ]);

    const firefly = resolveCreatureEncyclopedia('44136', 'zh-CN')!;
    expect(firefly.scientificName).toBe('Diaphanes');
    expect(firefly.primary.url).toBe(`https://baike.baidu.com/item/${encodeURIComponent('锯角雪萤')}/69366776`);
    expect(firefly.alternatives.map((l) => l.url)).toEqual([
      'https://en.wikipedia.org/wiki/Diaphanes_(beetle)',
      'https://www.inaturalist.org/taxa/571081',
    ]);

    const popillia = resolveCreatureEncyclopedia('44064', 'zh-CN')!;
    expect(popillia.scientificName).toBe('Popillia');
    expect(popillia.primary.url).toBe(`https://baike.baidu.com/item/${encodeURIComponent('弧丽金龟')}/9483538`);
    expect(popillia.alternatives.map((l) => l.url)).toEqual([
      `https://zh.wikipedia.org/wiki/${encodeURIComponent('弧丽金龟属')}`,
      'https://www.inaturalist.org/taxa/67761',
    ]);

    const opah = resolveCreatureEncyclopedia('41259', 'zh-CN')!;
    expect(opah.scientificName).toBe('Lampris guttatus');
    expect(opah.primary.title).toBe('月鱼');
    expect(opah.primary.url).toBe(`https://baike.baidu.com/item/${encodeURIComponent('月鱼')}/835994`);
    expect(opah.alternatives.map((l) => l.url)).toEqual([
      `https://zh.wikipedia.org/wiki/${encodeURIComponent('月魚')}`,
      'https://www.inaturalist.org/taxa/122916',
    ]);

    const blueLobster = resolveCreatureEncyclopedia('43085', 'zh-CN')!;
    expect(blueLobster.scientificName).toBe('Homarus gammarus');
    expect(blueLobster.primary.url).toBe(`https://baike.baidu.com/item/${encodeURIComponent('蓝色龙虾')}/5622192`);
    expect(blueLobster.alternatives.map((l) => l.url)).toEqual([
      `https://zh.wikipedia.org/wiki/${encodeURIComponent('歐洲螯龍蝦')}`,
      'https://www.inaturalist.org/taxa/62410',
    ]);

    const blueCrab = resolveCreatureEncyclopedia('43079', 'zh-CN')!;
    expect(blueCrab.scientificName).toBe('Callinectes sapidus');
    expect(blueCrab.primary.source).toBe('baidu');
    expect(blueCrab.primary.title).toBe('蓝蟹');
    expect(blueCrab.primary.url).toBe(`https://baike.baidu.com/item/${encodeURIComponent('蓝蟹')}/2238569`);
    expect(blueCrab.alternatives.map((l) => l.url)).toEqual([
      `https://zh.wikipedia.org/wiki/${encodeURIComponent('藍蟹')}`,
      'https://www.inaturalist.org/taxa/49504',
    ]);

    const tuna = resolveCreatureEncyclopedia('41289', 'zh-CN')!;
    expect(tuna.scientificName).toBe('Thunnus maccoyii');
    expect(tuna.primary.title).toBe('马苏金枪鱼');
    expect(tuna.primary.url).toBe(`https://baike.baidu.com/item/${encodeURIComponent('马苏金枪鱼')}/2160141`);
    expect(tuna.alternatives.map((l) => l.url)).toEqual([
      `https://zh.wikipedia.org/wiki/${encodeURIComponent('蓝鳍金枪鱼')}`,
      'https://www.inaturalist.org/taxa/114124',
    ]);
  });

  it('marks foreign-only species explicitly in zh-CN with zh Wiki -> en Wiki -> iNaturalist priority', () => {
    const goliath = resolveCreatureEncyclopedia('44091', 'zh-CN')!;
    expect(goliath.primary).toEqual({
      id: 'wiki:zh',
      source: 'wikipedia',
      wikiLang: 'zh',
      title: '大王花金龜',
      url: 'https://zh.wikipedia.org/wiki/%E5%A4%A7%E7%8E%8B%E8%8A%B1%E9%87%91%E9%BE%9C',
      requiresForeignNetwork: true,
    });
    expect(goliath.alternatives.map((link) => link.id)).toEqual(['wiki:en', 'inat']);

    const roseDanio = resolveCreatureEncyclopedia('41010', 'zh-CN')!;
    expect(roseDanio.primary).toEqual({
      id: 'wiki:en',
      source: 'wikipedia',
      wikiLang: 'en',
      title: 'Rose danio',
      url: 'https://en.wikipedia.org/wiki/Rose_danio',
      requiresForeignNetwork: true,
    });
    expect(roseDanio.alternatives.map((link) => link.id)).toEqual(['inat']);

    const reefLobster = resolveCreatureEncyclopedia('43076', 'zh-CN')!;
    expect(reefLobster.primary).toEqual({
      id: 'inat',
      source: 'inaturalist',
      url: 'https://www.inaturalist.org/taxa/100003',
      requiresForeignNetwork: true,
    });
    expect(reefLobster.alternatives).toEqual([]);
  });

  it('routes zh-TW/zh-HK/zh-Hant and overseas languages to matching Wikipedia with English & iNaturalist fallbacks', () => {
    for (const tag of ['zh-TW', 'zh-HK', 'zh-Hant']) {
      const beetle = resolveCreatureEncyclopedia('44052', tag)!;
      expect(beetle.primary.id).toBe('wiki:zh');
      expect(beetle.primary.requiresForeignNetwork).toBe(false);
      expect(beetle.alternatives.map((link) => link.id)).toEqual(['wiki:en', 'inat']);
    }

    expect(resolveCreatureEncyclopedia('44052', 'en-US')!.primary.url).toBe(
      'https://en.wikipedia.org/wiki/Japanese_rhinoceros_beetle',
    );
    expect(resolveCreatureEncyclopedia('44052', 'en-US')!.alternatives.map((link) => link.id)).toEqual(['inat']);

    const jaBeetle = resolveCreatureEncyclopedia('44052', 'ja-JP')!;
    expect(jaBeetle.primary.id).toBe('wiki:ja');
    expect(jaBeetle.alternatives.map((link) => link.id)).toEqual(['wiki:en', 'inat']);

    const koBeetle = resolveCreatureEncyclopedia('44052', 'ko-KR')!;
    expect(koBeetle.primary.id).toBe('wiki:ko');
    expect(koBeetle.alternatives.map((link) => link.id)).toEqual(['wiki:en', 'inat']);

    const viBeetle = resolveCreatureEncyclopedia('44052', 'vi-VN')!;
    expect(viBeetle.primary.id).toBe('wiki:vi');
    expect(viBeetle.alternatives.map((link) => link.id)).toEqual(['wiki:en', 'inat']);

    // Falls back to en Wikipedia when target language Wikipedia is unavailable.
    const jaDanio = resolveCreatureEncyclopedia('41010', 'ja-JP')!;
    expect(jaDanio.primary.id).toBe('wiki:en');
    expect(jaDanio.alternatives.map((link) => link.id)).toEqual(['inat']);

    // Falls back to the only available Wikipedia language (ja) when zh/en/inat are absent (44135 雪虫).
    const yukimushiEn = resolveCreatureEncyclopedia('44135', 'en-US')!;
    expect(yukimushiEn.primary.id).toBe('wiki:ja');
    expect(yukimushiEn.primary.requiresForeignNetwork).toBe(false);
    const yukimushiCn = resolveCreatureEncyclopedia('44135', 'zh-CN')!;
    expect(yukimushiCn.primary.source).toBe('baidu');
    expect(yukimushiCn.alternatives.map((link) => link.id)).toEqual(['wiki:ja']);
  });

  it('returns null for unknown creature IDs', () => {
    expect(resolveCreatureEncyclopedia('unknown-id', 'zh-CN')).toBeNull();
  });
});

import rawData from '@/data/handbook/creatureEncyclopedia.json';

export type DomesticSource = 'baidu' | 'kuaidong';
export type EncyclopediaSource = DomesticSource | 'wikipedia' | 'inaturalist';
export type WikiLang = 'zh' | 'en' | 'ja' | 'ko' | 'vi';

export interface RawDomesticEntry {
  readonly src: DomesticSource;
  readonly title: string;
  readonly id?: string;
}

export interface RawEncyclopediaEntry {
  readonly sci?: string;
  readonly cn?: RawDomesticEntry;
  readonly wiki?: Partial<Readonly<Record<WikiLang, string>>>;
  readonly inat?: number;
}

export interface EncyclopediaLink {
  readonly id: string;
  readonly source: EncyclopediaSource;
  readonly wikiLang?: WikiLang;
  readonly title?: string;
  readonly url: string;
  /** True when the link relies on a non-mainland site in a zh-CN mainland context. */
  readonly requiresForeignNetwork: boolean;
}

export interface ResolvedCreatureEncyclopedia {
  readonly scientificName?: string;
  readonly primary: EncyclopediaLink;
  readonly alternatives: readonly EncyclopediaLink[];
}

export const ENCYCLOPEDIA_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'baike.baidu.com',
  'www.baike.com',
  'zh.wikipedia.org',
  'en.wikipedia.org',
  'ja.wikipedia.org',
  'ko.wikipedia.org',
  'vi.wikipedia.org',
  'www.inaturalist.org',
]);

const entries: Readonly<Record<string, RawEncyclopediaEntry>> =
  rawData as Readonly<Record<string, RawEncyclopediaEntry>>;

export const creatureEncyclopediaIds: readonly string[] = Object.keys(entries);

type NormalizedLocale = 'zh-CN' | 'zh-TW' | 'en' | 'ja' | 'ko' | 'vi';

function normalizeLocale(language: string): NormalizedLocale {
  const lower = language.trim().toLowerCase();
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo' || lower.includes('hant')) {
    return 'zh-TW';
  }
  if (lower.startsWith('zh')) return 'zh-CN';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  if (lower.startsWith('vi')) return 'vi';
  return 'en';
}

function buildDomesticLink(cn: RawDomesticEntry): EncyclopediaLink | null {
  if (cn.src === 'baidu') {
    const title = cn.title.trim();
    if (!title) return null;
    const base = `https://baike.baidu.com/item/${encodeURIComponent(title)}`;
    const id = cn.id?.trim();
    return {
      id: 'baidu',
      source: 'baidu',
      title,
      url: id ? `${base}/${encodeURIComponent(id)}` : base,
      requiresForeignNetwork: false,
    };
  }
  if (cn.src === 'kuaidong') {
    const id = cn.id?.trim();
    const title = cn.title.trim();
    if (!id) return null;
    return {
      id: 'kuaidong',
      source: 'kuaidong',
      title: title || undefined,
      url: `https://www.baike.com/wikiid/${encodeURIComponent(id)}`,
      requiresForeignNetwork: false,
    };
  }
  return null;
}

function buildWikiLink(
  lang: WikiLang,
  rawTitle: string | undefined,
  requiresForeignNetwork: boolean,
): EncyclopediaLink | null {
  const title = rawTitle?.trim();
  if (!title) return null;
  const slug = encodeURIComponent(title.replace(/ /g, '_'));
  return {
    id: `wiki:${lang}`,
    source: 'wikipedia',
    wikiLang: lang,
    title,
    url: `https://${lang}.wikipedia.org/wiki/${slug}`,
    requiresForeignNetwork,
  };
}

function buildInatLink(
  taxonId: number | undefined,
  requiresForeignNetwork: boolean,
): EncyclopediaLink | null {
  if (typeof taxonId !== 'number' || !Number.isInteger(taxonId) || taxonId <= 0) {
    return null;
  }
  return {
    id: 'inat',
    source: 'inaturalist',
    url: `https://www.inaturalist.org/taxa/${taxonId}`,
    requiresForeignNetwork,
  };
}

function pushIfPresent(target: EncyclopediaLink[], link: EncyclopediaLink | null): void {
  if (link && !target.some((item) => item.id === link.id)) {
    target.push(link);
  }
}

export function getCreatureEncyclopediaEntry(creatureId: string): RawEncyclopediaEntry | undefined {
  return entries[creatureId];
}

const WIKI_FALLBACK_ORDER: readonly WikiLang[] = ['zh', 'en', 'ja', 'ko', 'vi'];

function firstAvailableWikiLink(
  wiki: Partial<Readonly<Record<WikiLang, string>>> | undefined,
  requiresForeignNetwork: boolean,
): EncyclopediaLink | null {
  if (!wiki) return null;
  for (const lang of WIKI_FALLBACK_ORDER) {
    const link = buildWikiLink(lang, wiki[lang], requiresForeignNetwork);
    if (link) return link;
  }
  return null;
}

export function resolveCreatureEncyclopedia(
  creatureId: string,
  language: string,
): ResolvedCreatureEncyclopedia | null {
  const entry = entries[creatureId];
  if (!entry) return null;

  const locale = normalizeLocale(language);
  const scientificName = entry.sci?.trim() || undefined;
  const wiki = entry.wiki;

  if (locale === 'zh-CN') {
    const domestic = entry.cn ? buildDomesticLink(entry.cn) : null;
    if (domestic) {
      const alternatives: EncyclopediaLink[] = [];
      const preferredWiki =
        buildWikiLink('zh', wiki?.zh, true)
        ?? buildWikiLink('en', wiki?.en, true)
        ?? firstAvailableWikiLink(wiki, true);
      pushIfPresent(alternatives, preferredWiki);
      pushIfPresent(alternatives, buildInatLink(entry.inat, true));
      return { scientificName, primary: domestic, alternatives };
    }

    const foreignChain: EncyclopediaLink[] = [];
    pushIfPresent(foreignChain, buildWikiLink('zh', wiki?.zh, true));
    pushIfPresent(foreignChain, buildWikiLink('en', wiki?.en, true));
    pushIfPresent(foreignChain, buildInatLink(entry.inat, true));
    if (foreignChain.length === 0) {
      pushIfPresent(foreignChain, firstAvailableWikiLink(wiki, true));
    }
    const [primary, ...alternatives] = foreignChain;
    if (!primary) return null;
    return { scientificName, primary, alternatives };
  }

  const preferredWikiLang: WikiLang = locale === 'zh-TW' ? 'zh' : locale;
  const chain: EncyclopediaLink[] = [];
  pushIfPresent(chain, buildWikiLink(preferredWikiLang, wiki?.[preferredWikiLang], false));
  if (preferredWikiLang !== 'en') {
    pushIfPresent(chain, buildWikiLink('en', wiki?.en, false));
  }
  pushIfPresent(chain, buildInatLink(entry.inat, false));
  if (chain.length === 0) {
    pushIfPresent(chain, firstAvailableWikiLink(wiki, false));
  }

  const [primary, ...alternatives] = chain;
  if (!primary) return null;
  return { scientificName, primary, alternatives };
}

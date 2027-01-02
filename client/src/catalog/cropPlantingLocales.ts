/**
 * Traditional Chinese (zh-TW), Japanese (ja-JP), and Korean (ko-KR) localization
 * tables for the Crop Planting, Compost N-P-K, Market Profit, and Lv.1–12 Roadmap
 * workbench. Simplified Chinese (zh-CN), English (en-US), and Vietnamese (vi-VN)
 * live directly in cropPlantingData.ts, cropPlanting.ts, fertilizer.ts and cropMarket.ts.
 */
import type { MutantColorTag } from './cropPlantingData';
import type { FertilizerId, FertilizerTypeDef } from './fertilizer';

export type ExtraCropLocale = 'zh-TW' | 'ja' | 'ko';

export function resolveExtraCropLocale(language: string): ExtraCropLocale | null {
  const lower = (language || '').toLowerCase();
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') return 'zh-TW';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  return null;
}

export const EXTRA_COLOR_TAG_LABELS: Record<ExtraCropLocale, Record<MutantColorTag, string>> = {
  'zh-TW': {
    变异红: '變異紅',
    变异黄: '變異黃',
    变异绿: '變異綠',
    变异青: '變異青',
    变异蓝: '變異藍',
    变异紫: '變異紫',
  },
  ja: {
    变异红: '変異レッド',
    变异黄: '変異イエロー',
    变异绿: '変異グリーン',
    变异青: '変異シアン',
    变异蓝: '変異ブルー',
    变异紫: '変異パープル',
  },
  ko: {
    变异红: '변이 레드',
    变异黄: '변이 옐로우',
    变异绿: '변이 그린',
    变异青: '변이 시안',
    变异蓝: '변이 블루',
    变异紫: '변이 퍼플',
  },
};

/** Fallback localized names for generic shrubs/saplings referenced in inducing plant lists. */
export const PLANT_NAME_FALLBACKS: Record<'en' | 'zh-TW' | 'ja' | 'ko' | 'vi', Readonly<Record<string, string>>> = {
  en: {
    中灌木丛: 'Medium Bush',
    南天竹丛: 'Nandina Bush',
    南天竹丛苗: 'Nandina Bush Sapling',
    塔法花树: 'Taffeh Blossom Tree',
    大灌木丛: 'Large Bush',
    奇异卷心菜丛: 'Strange Cabbage Bush',
    小南天竹丛: 'Small Nandina Bush',
    小栀子花丛: 'Small Gardenia Bush',
    小灌木丛: 'Small Bush',
    山莓丛: 'Raspberry Bush',
    杉树: 'Cedar Tree',
    杜鹃花丛: 'Azalea Bush',
    栀子花丛苗: 'Gardenia Bush Sapling',
    沙漠玫瑰丛: 'Desert Rose Bush',
    灌木丛: 'Bush',
    禾夏花树: 'Hexia Blossom Tree',
    苹果树: 'Apple Tree',
    超大灌木丛: 'Giant Bush',
    银杏树: 'Ginkgo Tree',
    鹤望兰丛: 'Bird of Paradise Bush',
  },
  'zh-TW': {
    中灌木丛: '中灌木叢',
    南天竹丛: '南天竹叢',
    南天竹丛苗: '南天竹叢苗',
    塔法花树: '塔法花樹',
    大灌木丛: '大灌木叢',
    奇异卷心菜丛: '奇異高麗菜叢',
    小南天竹丛: '小南天竹叢',
    小栀子花丛: '小梔子花叢',
    小灌木丛: '小灌木叢',
    山莓丛: '山莓叢',
    杉树: '杉樹',
    杜鹃花丛: '杜鵑花叢',
    栀子花丛苗: '梔子花叢苗',
    沙漠玫瑰丛: '沙漠玫瑰叢',
    灌木丛: '灌木叢',
    禾夏花树: '禾夏花樹',
    苹果树: '蘋果樹',
    超大灌木丛: '超大灌木叢',
    银杏树: '銀杏樹',
    鹤望兰丛: '天堂鳥叢',
  },
  ja: {
    中灌木丛: '中くらいの低木',
    南天竹丛: 'ナンテンの茂み',
    南天竹丛苗: 'ナンテンの苗木',
    塔法花树: 'タッファの花木',
    大灌木丛: '大きな低木',
    奇异卷心菜丛: '変わったキャベツの茂み',
    小南天竹丛: '小さなナンテンの茂み',
    小栀子花丛: '小さなクチナシの茂み',
    小灌木丛: '小さな低木',
    山莓丛: 'キイチゴの茂み',
    杉树: 'スギの木',
    杜鹃花丛: 'ツツジの茂み',
    栀子花丛苗: 'クチナシの苗木',
    沙漠玫瑰丛: '砂漠のバラの茂み',
    灌木丛: '低木',
    禾夏花树: 'ヘシャの花木',
    苹果树: 'リンゴの木',
    超大灌木丛: '特大の低木',
    银杏树: 'イチョウの木',
    鹤望兰丛: 'ゴクラクチョウカの茂み',
  },
  ko: {
    中灌木丛: '중형 관목',
    南天竹丛: '남천 덤불',
    南天竹丛苗: '남천 덤불 묘목',
    塔法花树: '타파 꽃나무',
    大灌木丛: '대형 관목',
    奇异卷心菜丛: '특이한 양배추 덤불',
    小南天竹丛: '작은 남천 덤불',
    小栀子花丛: '작은 치자나무 덤불',
    小灌木丛: '소형 관목',
    山莓丛: '산딸기 덤불',
    杉树: '삼나무',
    杜鹃花丛: '진달래 덤불',
    栀子花丛苗: '치자나무 덤불 묘목',
    沙漠玫瑰丛: '사막장미 덤불',
    灌木丛: '관목',
    禾夏花树: '헤샤 꽃나무',
    苹果树: '사과나무',
    超大灌木丛: '초대형 관목',
    银杏树: '은행나무',
    鹤望兰丛: '극락조화 덤불',
  },
  vi: {
    中灌木丛: 'Bụi cây vừa',
    南天竹丛: 'Bụi Nam Thiên Trúc',
    南天竹丛苗: 'Cây giống Nam Thiên Trúc',
    塔法花树: 'Cây hoa Taffeh',
    大灌木丛: 'Bụi cây lớn',
    奇异卷心菜丛: 'Bụi Bắp Cải Kỳ Dị',
    小南天竹丛: 'Bụi Nam Thiên Trúc nhỏ',
    小栀子花丛: 'Bụi Hoa Dành Dành nhỏ',
    小灌木丛: 'Bụi cây nhỏ',
    山莓丛: 'Bụi Mâm Xôi',
    杉树: 'Cây Sam',
    杜鹃花丛: 'Bụi Hoa Đỗ Quyên',
    栀子花丛苗: 'Cây giống Hoa Dành Dành',
    沙漠玫瑰丛: 'Bụi Hồng Sa Mạc',
    灌木丛: 'Bụi cây',
    禾夏花树: 'Cây hoa Hexia',
    苹果树: 'Cây Táo',
    超大灌木丛: 'Bụi cây đại',
    银杏树: 'Cây Ngân Hạnh',
    鹤望兰丛: 'Bụi Thiên Điểu',
  },
};

export interface ExtraFertilizerTypeText {
  name: string;
  condSummary: string;
  effect: string;
  pitfall: string;
}

export const EXTRA_FERTILIZER_TYPES: Record<ExtraCropLocale, Record<FertilizerId, ExtraFertilizerTypeText>> = {
  'zh-TW': {
    PROLIFIC: {
      name: '碩果累累肥',
      condSummary: '基礎權重 50%（未觸發提質或速生條件時佔比最高）',
      effect: '產量分 +60，提升普通與奇異作物的多果率（期望約 1.33 果／株）；品質分與果王率加成為 0',
      pitfall: '對「豐碩作物」與「夢幻／煥彩果王」無效（鎖定 1 顆），且完全不提升出紫率與果王率（無肥高紫率來自好友澆水 4.17%→12.50%）',
    },
    SUPERIOR: {
      name: '精品提質肥',
      condSummary: '隱藏門檻：氮 N ≥ 8 且 鉀 K ≥ 2 → 額外 +20%（優先級最高）',
      effect: '品質分 +100，是滿澆水時把果王／金色 3 星機率從 4% 翻倍至 8% 的唯一手段（出紫率升至 16.3%）',
      pitfall: '每茬僅可施 1 次肥；好友澆水僅拉升無肥紫率（4.17%→12.50%）而不提高果王率；另須防蟲害（生蟲扣 50 分會讓果王率從 8% 腰斬回 4%）',
    },
    FASTER: {
      name: '速生促根肥',
      condSummary: '隱藏門檻：磷 P ≥ 6 且 鉀 K ≥ 2 → 額外 +20%（僅未觸發提質時生效）',
      effect: '將 2 日熟作物單茬成熟週期從 2 天縮至 1 天，並自動補齊跳過那一天的 1000 品質分',
      pitfall: '對 5 種單日熟作物（小麥／水稻／辣椒／大蒜／火龍果）無效；衝果王切勿使用：2 日熟施用後無法再疊提質肥，品質分鎖死 2000，令果王率從 8% 腰斬回 4% 並破壞錯峰輪作',
    },
  },
  ja: {
    PROLIFIC: {
      name: '豊作肥料',
      condSummary: '基本ウェイト 50%（品質向上・速成の条件を満たさない場合に最大）',
      effect: '収穫量スコア +60、通常・変わった作物の複数収穫率を上昇（期待約 1.33 個／株）。品質・王様確率への加算は 0',
      pitfall: '「大きな作物」および「夢幻・輝く王様作物」には無効（1 個固定）で、紫率・王様率も上がりません（無肥料時の紫率上昇 4.17%→12.50% はフレンド水やりの効果）',
    },
    SUPERIOR: {
      name: '上質肥料',
      condSummary: '隠し条件：N ≥ 8 かつ K ≥ 2 → 追加 +20%（最優先）',
      effect: '品質スコア +100、毎日水やり時の王様／金★3 確率を 4% から 8% へ倍増できる唯一の手段（紫率も 16.3% に上昇）',
      pitfall: '1 回の収穫周期につき施肥は 1 回のみ。フレンド水やりは無肥料時の紫率（4.17%→12.50%）を上げますが王様率は上げません。虫害（-50 点）で王様率が 8%→4% に半減するため要注意',
    },
    FASTER: {
      name: '速成肥料',
      condSummary: '隠し条件：P ≥ 6 かつ K ≥ 2 → 追加 +20%（上質条件未達成時のみ発動）',
      effect: '2 日作物の 1 回の収穫周期を 2 日から 1 日へ短縮し、短縮分の品質スコア +1000 を自動補填',
      pitfall: '1 日成熟の 5 作物（小麦・米・トウガラシ・ニンニク・ドラゴンフルーツ）には無効。王様狙いでは使用厳禁：2 日作物では上質肥料と併用できず品質点が 2000 固定となり、王様率が 8%→4% に半減し交互輪作も崩れます',
    },
  },
  ko: {
    PROLIFIC: {
      name: '풍작 비료',
      condSummary: '기본 가중치 50%(고급·속성 조건 미충족 시 가장 높은 비중)',
      effect: '수확량 점수 +60, 일반·특이한 작물의 다수확 확률 증가(기대 약 1.33개/그루). 품질·대왕 확률 보너스는 0',
      pitfall: '「풍성한 작물」과 「환상·빛나는 대왕 작물」에는 효과 없으며(1개 고정), 보라·대왕 확률도 올리지 않습니다(무비료 보라율 4.17%→12.50%는 친구 물주기 효과)',
    },
    SUPERIOR: {
      name: '고급 비료',
      condSummary: '숨은 조건: N ≥ 8 및 K ≥ 2 → 추가 +20%(최우선 적용)',
      effect: '품질 점수 +100, 충분한 물주기 시 대왕/금색 3성 확률을 4%에서 8%로 2배 올리는 유일한 수단(보라율 16.3%)',
      pitfall: '수확 주기당 1회만 시비 가능. 친구 물주기는 무비료 보라율(4.17%→12.50%)만 올리고 대왕 확률은 올리지 않습니다. 해충(-50점) 발생 시 대왕 확률이 8%→4%로 반감되니 주의하세요',
    },
    FASTER: {
      name: '속성 비료',
      condSummary: '숨은 조건: P ≥ 6 및 K ≥ 2 → 추가 +20%(고급 조건 미발동 시에만 적용)',
      effect: '2일 작물의 1수확 주기를 2일에서 1일로 단축하고 단축된 하루치 품질 점수 +1000 자동 보정',
      pitfall: '단일 성숙 작물 5종(밀·벼·고추·마늘·용과)에는 효과 없음. 대왕 작물 재배 시 사용 금지: 2일 작물에서 고급 비료와 중첩할 수 없어 품질 점수가 2000에 고정되며 대왕 확률이 8%→4%로 반감되고 교대 윤작도 깨집니다',
    },
  },
};

export function fertilizerEffect(type: FertilizerTypeDef, language: string): string {
  const extra = resolveExtraCropLocale(language);
  if (extra) return EXTRA_FERTILIZER_TYPES[extra][type.id].effect;
  return language === 'vi-VN' ? type.effectVi : language.startsWith('zh') ? type.effectZh : type.effectEn;
}

export interface ExtraFertilizerMaterialText {
  name: string;
  examples: string;
}

export const EXTRA_FERTILIZER_MATERIALS: Record<ExtraCropLocale, Record<string, ExtraFertilizerMaterialText>> = {
  'zh-TW': {
    withered: { name: '枯萎苗 / 神祕菜餚', examples: '多茬作物收 3 茬後的枯萎苗（N/P/K 全 +5 萬能素材！）' },
    grass: { name: '雜草 / 野草', examples: '星球雜草、緹卡除草箱每日領草（補鉀 K 最划算！）' },
    bush: { name: '灌木', examples: '各類灌木植株（提供鉀 K，且數量分比雜草高 4 倍）' },
    tree: { name: '樹木', examples: '普通果樹／樹苗（高鉀 K 原料）' },
    crop_fruit: { name: '作物果實 / 水果', examples: '瘦小／普通作物、樹上搖下的蘋果／李子／芒果（高氮 N）' },
    mushroom: { name: '蘑菇', examples: '野外採集的各類蘑菇（高氮 N）' },
    wood_flower_ore: { name: '木材 / 花朵 / 礦產', examples: '碎木、多餘普通花朵、常見石料（低氮 N 補分）' },
    resin: { name: '樹膠', examples: '敲樹掉落的樹膠（低氮 N 但數量分極高）' },
    fish_bug_sea: { name: '魚類 / 昆蟲 / 趕海生物', examples: '多餘低星魚、昆蟲、螃蟹貝類（最高磷 P + 高數量分）' },
    beach_shell: { name: '沙灘拾取物（貝殼等）', examples: '海邊隨手撿的貝殼／海星（零成本補磷 P）' },
  },
  ja: {
    withered: { name: '枯れた苗 / 謎の料理', examples: '連作 3 回収穫後の枯れた苗（N/P/K すべて +5 の万能素材！）' },
    grass: { name: '雑草 / 野草', examples: '惑星の雑草・ティカの除草ボックス（K 補充が最安！）' },
    bush: { name: '低木', examples: '各種低木（K を供給し、量スコアが雑草の 4 倍）' },
    tree: { name: '木', examples: '通常の果樹・苗木（高 K 素材）' },
    crop_fruit: { name: '作物 / 果物', examples: '小さな／通常の作物、リンゴ・スモモ・マンゴー（高 N）' },
    mushroom: { name: 'キノコ', examples: 'フィールド採集の各種キノコ（高 N）' },
    wood_flower_ore: { name: '木材 / 花 / 鉱石', examples: '木片、余った通常の花、石材（低 N のスコア調整用）' },
    resin: { name: '樹液', examples: '木を叩いて落ちる樹液（低 N だが量スコアが非常に高い）' },
    fish_bug_sea: { name: '魚 / 虫 / 潮干狩りの生き物', examples: '余った低レア魚・虫・カニや貝（最高 P + 高量スコア）' },
    beach_shell: { name: '砂浜の拾い物（貝殻など）', examples: '浜辺で拾える貝殻・ヒトデ（コスト 0 の P 補充）' },
  },
  ko: {
    withered: { name: '시든 모종 / 수수께끼 요리', examples: '3회 수확 후 시든 모종(N/P/K 모두 +5 만능 재료!)' },
    grass: { name: '잡초 / 들풀', examples: '플래닛 잡초, 티카 제초 상자(가장 저렴한 K 공급원!)' },
    bush: { name: '관목', examples: '각종 관목(K 공급, 수량 점수가 잡초의 4배)' },
    tree: { name: '나무', examples: '일반 과일나무·묘목(고 K 재료)' },
    crop_fruit: { name: '작물 열매 / 과일', examples: '비실한·일반 작물, 사과·자두·망고(고 N)' },
    mushroom: { name: '버섯', examples: '야외 채집 버섯류(고 N)' },
    wood_flower_ore: { name: '목재 / 꽃 / 광석', examples: '나무 조각, 남는 일반 꽃, 돌(저 N 점수 채우기)' },
    resin: { name: '수액', examples: '나무를 두드려 얻는 수액(저 N이지만 수량 점수 매우 높음)' },
    fish_bug_sea: { name: '물고기 / 곤충 / 갯벌 생물', examples: '남는 저성급 물고기·곤충·게·조개(최고 P + 높은 수량 점수)' },
    beach_shell: { name: '해변 채집물(조개껍데기 등)', examples: '해변에서 줍는 조개·불가사리(무비용 P 보충)' },
  },
};

export function formatExtraMarketAdvice(
  locale: ExtraCropLocale,
  kind: 'empty' | 'limit' | 'off_period' | 'high_friend' | 'high_own' | 'mid' | 'low',
  params: { friendPricePct: number; ownPricePct: number; sellFriendCount: number; sellOwnCount: number; friendExtraGain: number },
): string {
  if (locale === 'zh-TW') {
    switch (kind) {
      case 'empty':
        return '請輸入可出售的作物數量，再查看出貨建議。';
      case 'limit':
        return '今日菜市出貨額度已用完，剩餘作物可留待額度重新整理後再出售。';
      case 'off_period':
        return '非當期收穫作物會直接打 5 折，不建議現在賣給菜市（留作烹飪／堆肥原料更划算）。';
      case 'high_friend':
        return `好友／街市報價已達高利潤區（${params.friendPricePct}%），建議優先串門出貨 ${params.sellFriendCount} 顆，比本星多賺 ${params.friendExtraGain} 碎錢！`;
      case 'high_own':
        return `本星報價已達高利潤區（${params.ownPricePct}%），直接在本星出貨 ${params.sellOwnCount} 顆落袋為安！`;
      case 'mid':
        return '目前屬於中等偏高價位，可按需出貨，或順手去星空街市公共菜價板看看有沒有 200%+ 高價星。';
      case 'low':
        return '目前報價偏低（<150%），建議留著等 12:00 / 20:00 刷價，或去星空街市公共菜價板找高價星出貨。';
    }
  }
  if (locale === 'ja') {
    switch (kind) {
      case 'empty':
        return '売却できる作物の数を入力すると、出荷の提案が表示されます。';
      case 'limit':
        return '本日の青果市売却上限に達しました。残りの作物は上限リセット後に売却しましょう。';
      case 'off_period':
        return '今期以外の収穫作物は 50% 減額されるため、売却せず料理や堆肥の素材にするのがお得です。';
      case 'high_friend':
        return `フレンド／広場の買値が高収益圏（${params.friendPricePct}%）です！先に ${params.sellFriendCount} 個売却すると自星より +${params.friendExtraGain} コインお得です。`;
      case 'high_own':
        return `自星の買値が高収益圏（${params.ownPricePct}%）です！このまま自星で ${params.sellOwnCount} 個売却して利益確定しましょう。`;
      case 'mid':
        return '中〜高めの相場です。必要に応じて売却するか、星海マーケットの価格板で 200%+ の星を探してみましょう。';
      case 'low':
        return '相場が低め（<150%）です。12:00 / 20:00 の更新を待つか、マーケットで高価買取の星を探すのがおすすめです。';
    }
  }
  switch (kind) {
    case 'empty':
      return '판매할 수 있는 작물 수를 입력하면 판매 제안을 확인할 수 있어요.';
    case 'limit':
      return '오늘 채소 시장 판매 한도를 모두 사용했습니다. 남은 작물은 한도 초기화 후 판매하세요.';
    case 'off_period':
      return '비당기 수확 작물은 50% 감액되므로 지금 판매하기보다 요리나 퇴비 재료로 쓰는 편이 유리합니다.';
    case 'high_friend':
      return `친구·광장 시세가 고수익 구간(${params.friendPricePct}%)입니다! 먼저 ${params.sellFriendCount}개를 판매하면 내 플래닛보다 +${params.friendExtraGain} 코인 더 얻습니다.`;
    case 'high_own':
      return `내 플래닛 시세가 고수익 구간(${params.ownPricePct}%)입니다! 바로 ${params.sellOwnCount}개를 판매해 수익을 확정하세요.`;
    case 'mid':
      return '중상위 시세입니다. 필요에 따라 판매하거나 은하 바자르 시세판에서 200%+ 플래닛을 찾아보세요.';
    case 'low':
      return '시세가 낮습니다(<150%). 12:00 / 20:00 시세 갱신을 기다리거나 바자르에서 고가 매입 플래닛을 찾아보세요.';
  }
}

import { DisclosureSummary } from '@/components/ui/Disclosure';
import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { getRecipeName } from '@/utils/cuisineRecipes';
import { CROP_CATALOG, type CropDef } from '@/utils/cropPlanting';
import { cropDetails, dreamcrownNotes, recipesForCrop } from '@/utils/handbookCrops';
import { uiLanguage } from '@/i18n';
import { isVietnameseLanguage, localizedItemName } from '@/utils/handbook';
import { ownedRecipeIds } from '@/utils/cuisineOwnedRecipes';
import { useCuisineRecordStore } from '@/stores/cuisineRecordStore';
import { localizeFlowerText } from '@/utils/handbookFlowers';
import { HandbookItemIcon } from './HandbookItemIcon';
import { HandbookHero, HandbookLink, HandbookSection, handbookControl } from './HandbookUI';

interface PlantingItem {
  name: string;
  label: string;
}

function PlantingGrid({
  items,
  label,
  columns = 3,
  emptyLabel,
}: {
  items: ReadonlyArray<PlantingItem | null>;
  label: string;
  columns?: 2 | 3;
  emptyLabel?: string;
}) {
  return (
    <figure className="w-fit space-y-2 rounded-lg bg-bg-secondary p-3">
      <figcaption className="text-xs font-semibold">{label}</figcaption>
      <div className={columns === 2 ? 'grid w-fit grid-cols-2 gap-1' : 'grid w-fit grid-cols-3 gap-1'}>
        {items.map((item, index) => item ? (
          <HandbookItemIcon key={index} {...item} size={39} />
        ) : (
          <div
            key={index}
            data-crop-empty-slot="true"
            data-mp-tooltip={emptyLabel}
            aria-label={emptyLabel}
            className="flex h-[39px] w-[39px] items-center justify-center overflow-hidden rounded-lg border border-dashed border-border bg-bg-primary/60 px-0.5 text-micro font-semibold leading-none text-text-secondary"
          >
            <span className="truncate">{emptyLabel}</span>
          </div>
        ))}
      </div>
    </figure>
  );
}

interface Props {
  crop: CropDef;
  owned: ReadonlySet<number>;
  onToggle: (id: number) => void;
  onRadiant: () => void;
  onRecipe?: (id: string) => void;
}

type NoteLocale = 'zh-TW' | 'en' | 'ja' | 'ko' | 'vi';

const DREAMCROWN_NOTES_LOCALES: Readonly<Record<NoteLocale, Readonly<Record<string, { title: string; body: string }>>>> = {
  'zh-TW': {
    bountiful: {
      title: '同種相鄰 → 豐碩',
      body: '周圍種植同種作物更容易長出豐碩作物。每日澆水的同種作物田在成熟時，有機會結出體型巨大的豐碩果實。',
    },
    odd: {
      title: '混種相鄰 → 奇異',
      body: '周圍混種不同作物更容易長出奇異作物。每日澆水的混種田在成熟時，有機會結出外型或顏色奇特的奇異果實。',
    },
    'community-dig': {
      title: '用鏟子挖起突變植株',
      body: '豐碩與奇異植株需用鏟子挖起收進背包再移植拼擺；直接採摘只會獲得果實而失去植株。',
    },
    'community-dreamcrown': {
      title: '夢幻果王種植方法',
      body: '在 2×2 方格內放入 1 株成熟豐碩、1 株成熟奇異與 1 株同種待熟普通苗（獨立 2+1，僅需 3 塊耕地），第 4 格務必留空或鋪設真·不可種植硬質路面（不可種花，並避開庭院碎石路／公園石板路／簡易花壇路／花野棲居花徑路）。同一結算日一對親本至多鎖定 1 株待熟苗，失敗亦不解鎖，切勿同日共享親本（2 日熟作物可隔日錯峰共用）；每日澆水基礎成王率 4%，精品提質肥可翻倍至 8%，成功後佔 4 格並消耗這 3 株作物（種植 Lv.6 解鎖）。',
    },
    'community-stunted': {
      title: '瘦小作物來源',
      body: '依玩家社群經驗，缺乏澆水可能使作物退化為瘦小形態。遊戲內亦提示：適時澆水能讓作物更具活力。',
    },
  },
  en: {
    bountiful: {
      title: 'Same-crop planting → Plump',
      body: 'Planting the same crop in adjacent tiles raises the chance of Plump crops. Watering a same-crop patch daily can yield oversized Plump fruits at harvest.',
    },
    odd: {
      title: 'Mixed-crop planting → Strange',
      body: 'Mixing different crops in adjacent tiles raises the chance of Strange crops. Watering a mixed patch daily can yield unusual colors or shapes at harvest.',
    },
    'community-dig': {
      title: 'Dig up mutant plants with a shovel',
      body: 'Dig up Plump and Strange plants with a shovel to store them before arranging a Dreamcrown layout; harvesting directly collects the fruit and removes the plant.',
    },
    'community-dreamcrown': {
      title: 'Growing Dreamcrown crops',
      body: 'Arrange 1 mature Plump, 1 mature Strange, and 1 maturing normal seedling of the same crop in a 2×2 square (independent 2+1, only 3 tilled plots), leaving the 4th tile empty or paved with a true non-plantable hard road (no flowers, and avoid the 4 plantable stone/path roads: Courtyard Gravel, Park Flagstone, Simple Flowerbed, and Floral Path). One parent pair locks to at most 1 seedling maturing on the same day even on failure—do not share parents on the same settlement day (2-day crops may share across staggered alternating days). Daily watering gives a 4% King rate, doubled to 8% with Superior Fertilizer; success consumes the 3 plants and occupies 2×2 (unlocked at Planting Lv. 6).',
    },
    'community-stunted': {
      title: 'How Stunted crops occur',
      body: 'Community testing indicates skipping watering can downgrade crops into Stunted variants. The game also reminds you that regular watering keeps crops vigorous.',
    },
  },
  ja: {
    bountiful: {
      title: '同種隣接 → 大きな作物',
      body: '同じ作物を隣接して植えると「大きな作物」が出やすくなります。毎日水やりした同種畑では、収穫時に大きな実がなることがあります。',
    },
    odd: {
      title: '混植隣接 → 変わった作物',
      body: '異なる作物を混ぜて隣接させると「変わった作物」が出やすくなります。毎日水やりした混植畑では、色や形が珍しい実がなることがあります。',
    },
    'community-dig': {
      title: '変異株はスコップで掘り起こす',
      body: '大きな株・変わった株はそのまま収穫せず、スコップで掘り起こしてバッグに保管してから配置しましょう。直接収穫すると実だけになり株が失われます。',
    },
    'community-dreamcrown': {
      title: '夢幻の王様作物の育て方',
      body: '2×2 マス内に同種の成熟した「大きな株」1 株・「変わった株」1 株・成熟待ちの通常苗 1 株を配置し（独立 2+1・耕地は 3 マスのみ）、4 マス目は空欄または本当に花が生えない硬質舗装にします（花を置くと王様発生率 0%。庭の砂利道・公園の石畳・簡易花壇道・花野の小道など花が生える 4 種の舗装は不可）。同じ決算日に親株ペアがロックできる苗は最大 1 株（失敗しても解除されない）のため、同日に親株を共有しないでください（2 日作物は成熟日を 1 日ずらす交互輪作のみ可）。毎日水やりで基本 4%、上質肥料で 8% に倍増し、成功すると 3 株を消費して 2×2 を占有します（栽培 Lv.6 で解放）。',
    },
    'community-stunted': {
      title: '小さな作物の発生条件',
      body: 'コミュニティ検証によると、水やり不足で「小さな作物」に劣化する場合があります。ゲーム内でもこまめな水やりが推奨されています。',
    },
  },
  ko: {
    bountiful: {
      title: '동종 인접 → 풍성한 작물',
      body: '같은 작물을 나란히 심으면 풍성한 작물이 나올 확률이 높아집니다. 매일 물을 준 동종 밭에서 수확 시 큼직한 풍성한 열매가 열릴 수 있습니다.',
    },
    odd: {
      title: '혼합 재배 → 특이한 작물',
      body: '서로 다른 작물을 섞어 심으면 특이한 작물이 나올 확률이 높아집니다. 매일 물을 준 혼합 밭에서 독특한 색이나 모양의 열매가 열릴 수 있습니다.',
    },
    'community-dig': {
      title: '변이 작물은 삽으로 캐내기',
      body: '풍성한·특이한 작물은 바로 수확하지 말고 삽으로 캐내 가방에 보관한 뒤 배치하세요. 직접 수확하면 열매만 얻고 작물이 사라집니다.',
    },
    'community-dreamcrown': {
      title: '환상 대왕 작물 재배법',
      body: '2×2 칸 안에 같은 작물의 성숙한 풍성한 그루 1개, 성숙한 특이한 그루 1개, 성숙 대기 일반 모종 1개를 두고(독립 2+1, 경작지 3칸), 4번째 칸은 비워 두거나 꽃이 자라지 않는 진짜 경질 포장 도로를 까세요(꽃 배치 시 0%, 정원 자갈길·공원 돌길·간이 화단길·꽃들판 오솔길 등 식재 가능 4종 도로 금지). 같은 정산일에는 부모 쌍 1조당 최대 1그루만 판정하며 실패해도 잠금이 풀리지 않으므로 당일 부모를 공유하지 마세요(2일 작물은 수확일을 하루 엇갈린 교대 윤작 가능). 매일 물주기 기본 4%, 고급 비료로 8%로 2배 상승하며 성공 시 3그루를 소모하고 2×2를 차지합니다(재배 Lv.6 해금).',
    },
    'community-stunted': {
      title: '비실한 작물 발생 원인',
      body: '커뮤니티 경험상 물주기가 부족하면 비실한 작물로 퇴화할 수 있습니다. 게임 내에서도 꾸준한 물주기를 권장합니다.',
    },
  },
  vi: {
    bountiful: {
      title: 'Trồng cùng loại → Tươi Tốt',
      body: 'Trồng cùng một loại cây xung quanh sẽ dễ ra cây Tươi Tốt hơn. Ruộng trồng cùng loại được tưới nước mỗi ngày khi chín có khả năng mọc ra quả Tươi Tốt kích thước lớn.',
    },
    odd: {
      title: 'Trồng xen kẽ → Kỳ Dị',
      body: 'Trồng xen kẽ nhiều loại cây khác nhau xung quanh sẽ dễ ra cây Kỳ Dị hơn. Ruộng trồng xen kẽ được tưới nước mỗi ngày khi chín có khả năng ra quả Kỳ Dị có màu sắc hoặc hình dáng lạ.',
    },
    'community-dig': {
      title: 'Dùng xẻng đào cây đột biến',
      body: 'Cây Tươi Tốt và Kỳ Dị cần dùng xẻng đào cất vào túi rồi mới mang đi trồng ghép; nếu hái trực tiếp sẽ chỉ nhận quả và mất cây.',
    },
    'community-dreamcrown': {
      title: 'Cách trồng Vua Mộng Ảo',
      body: 'Đặt 1 cây Tươi Tốt trưởng thành, 1 cây Kỳ Dị trưởng thành và 1 cây giống thường cùng loại sắp chín trong khu 2×2 (độc lập 2+1, chỉ cần 3 ô đất trồng); ô thứ 4 bắt buộc để trống hoặc lát đường cứng không trồng hoa được (đặt hoa sẽ chặn hẳn 0%; tránh 4 loại đường giả cứng có thể mọc hoa: Đường Sỏi Sân Vườn, Đường Đá Công Viên, Đường Bồn Hoa Đơn Giản, Đường Hoa Dã Ngoại). Trong cùng ngày kết toán, mỗi cặp cây bố mẹ chỉ khóa tối đa 1 cây con (thất bại cũng không mở khóa), nên không dùng chung bố mẹ trong cùng ngày (cây 2 ngày có thể luân phiên lệch ngày chín). Tưới nước mỗi ngày có tỷ lệ 4%, bón Phân Thượng Hạng tăng gấp đôi lên 8%; khi thành công sẽ tiêu hao 3 cây và chiếm trọn 2×2 (mở ở Trồng trọt cấp 6).',
    },
    'community-stunted': {
      title: 'Nguồn gốc cây Nhỏ Còm',
      body: 'Theo kinh nghiệm cộng đồng, thiếu nước tưới có thể khiến cây thoái hóa thành dạng Nhỏ Còm. Trong game cũng nhắc: tưới nước hợp lý giúp cây trồng tràn đầy sức sống hơn.',
    },
  },
};

function resolveNoteLocale(language: string): NoteLocale | null {
  const lower = language.toLowerCase();
  if (lower === 'zh-cn') return null;
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') return 'zh-TW';
  if (lower.startsWith('zh')) return null;
  if (isVietnameseLanguage(language)) return 'vi';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  return 'en';
}

export function CropHandbookDetail({ crop, owned, onToggle, onRadiant, onRecipe }: Props) {
  const { t, i18n } = useTranslation();
  // 「可以做的菜」上的勾：料理食谱工作台当前账号的图鉴收集
  const cuisineRecord = useCuisineRecordStore((state) => state.view?.record ?? null);
  const knownRecipes = useMemo(() => ownedRecipeIds(cuisineRecord), [cuisineRecord]);
  useEffect(() => {
    if (!useCuisineRecordStore.getState().view) void useCuisineRecordStore.getState().load();
  }, []);
  const lang = uiLanguage(i18n.language);
  const isZh = lang.toLowerCase().startsWith('zh');
  const noteLocale = resolveNoteLocale(lang);
  const detail = cropDetails[crop.seedId];
  const recipes = recipesForCrop(crop.seedId);
  if (!detail) return null;
  const plantingItem = (name: string, enName?: string): PlantingItem => ({
    name,
    label: localizedItemName(name, enName, lang),
  });
  const seed = plantingItem(detail.seedName, detail.seedEnName);
  const getFruit = (tier: string) => crop.fruits.find((fruit) => fruit.id === detail.fruits[tier]);
  const normal = getFruit('normal');
  const dream = getFruit('dreamcrown');
  const dreamIcon = dream && plantingItem(dream.name);
  const odd = getFruit('odd');
  const bountiful = getFruit('bountiful');
  const mixed = CROP_CATALOG.filter((entry) => entry.seedId !== crop.seedId).slice(0, 8)
    .map((entry) => {
      const entryDetail = cropDetails[entry.seedId];
      return plantingItem(entryDetail?.seedName ?? entry.name, entryDetail?.seedEnName);
    });
  mixed.splice(4, 0, seed);
  const guideIds = ['bountiful', 'odd', 'community-dig', 'community-dreamcrown', 'community-stunted'];
  return (
    <div className="space-y-4">
      <HandbookHero name={localizedItemName(crop.name, detail.enName, lang)} icon={crop.name}
        caption={isZh ? [crop.name, detail.twName, detail.enName].filter(Boolean).join(' · ') : undefined}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {dreamIcon && <HandbookItemIcon {...dreamIcon} size={38} />}
          <span>{detail.seasonRaw === '1,12' ? t('handbook.labels.yearRound') : detail.seasonRaw} · {t('handbook.harvestRounds', { count: crop.rounds })}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {normal && <button type="button" className={handbookControl} aria-pressed={owned.has(normal.id)} onClick={() => onToggle(normal.id)}>
            {t(owned.has(normal.id) ? 'handbook.planted' : 'handbook.markPlanted')}
          </button>}
          {dream && <button type="button" className={handbookControl} aria-pressed={owned.has(dream.id)} onClick={() => onToggle(dream.id)}>
            {t(owned.has(dream.id) ? 'handbook.dreamOwned' : 'handbook.markDream')}
          </button>}
          <button type="button" className={handbookControl} onClick={onRadiant}>{t('handbook.toRadiant')}</button>
        </div>
      </HandbookHero>
      <HandbookSection title={t('handbook.dreamGuide')}>
        <ol className="space-y-4 text-sm">
          <li>
            <h4 className="font-semibold">1. {t('handbook.dreamStepOne')}</h4>
            <div className="mt-2 flex flex-wrap gap-3">
              <PlantingGrid label={t('handbook.sameCrop')} items={Array<PlantingItem>(9).fill(seed)} />
              <PlantingGrid label={t('handbook.mixedCrop')} items={mixed} />
            </div>
          </li>
          <li>
            <h4 className="font-semibold">2. {t('handbook.dreamStepTwo')}</h4>
            <PlantingGrid
              columns={2}
              label={t('handbook.adjacent')}
              emptyLabel={t('cropWorkbench.cellEmpty')}
              items={[
                plantingItem(bountiful?.name ?? crop.name),
                plantingItem(odd?.name ?? crop.name),
                seed,
                null,
              ]}
            />
          </li>
          <li>
            <h4 className="font-semibold">3. {t('handbook.dreamStepThree')}</h4>
            <p className="flex flex-wrap items-center gap-2 text-text-secondary">
              {dreamIcon && <HandbookItemIcon {...dreamIcon} size={42} />}
              {t('handbook.dreamSpace', { price: crop.kingPrice })}
            </p>
          </li>
        </ol>
        <details>
          <DisclosureSummary className="text-sm font-medium">{t('handbook.guideSources')}</DisclosureSummary>
          {dreamcrownNotes.filter((entry) => guideIds.includes(entry.id)).map((entry) => {
            const locNote = noteLocale ? DREAMCROWN_NOTES_LOCALES[noteLocale][entry.id] : undefined;
            return (
              <p className="mt-2 text-xs text-text-secondary" key={entry.id}>
                {locNote ? `${locNote.title} · ${locNote.body}` : `${entry.title} · ${entry.body}`}
              </p>
            );
          })}
        </details>
      </HandbookSection>
      <HandbookSection title={t('handbook.cropInfo')}>
        <HandbookLink icon={detail.seedName}>
          {seed.label}
          {isZh && seed.label !== detail.seedEnName ? ` · ${detail.seedEnName}` : ''}
        </HandbookLink>
        {detail.seedShop.map((shop) => (
          <p className="text-sm" key={shop.name}>
            {localizeFlowerText(shop.name, t, i18n.language) ?? shop.name} · {shop.prices.join(' / ')}{' '}
            {localizeFlowerText(shop.currency, t, i18n.language) ?? shop.currency}
          </p>
        ))}
        <p className="text-sm text-text-secondary">{t('handbook.cropMetrics', { stages: crop.stages, rounds: crop.rounds, fruits: detail.maxFruits })}</p>
        <p className="text-xs text-text-secondary">{t('handbook.stagesHint')}</p>
      </HandbookSection>
      <HandbookSection title={`${t('handbook.cropRecipes')} · ${recipes.length}`}>
        <div className="flex flex-wrap gap-2">
          {recipes.map((recipe) => <HandbookLink key={recipe.id} icon={recipe.name} onClick={onRecipe && (() => onRecipe(recipe.id))}>
            {getRecipeName(recipe)} {knownRecipes.has(recipe.id) && '✓'}
          </HandbookLink>)}
        </div>
      </HandbookSection>
    </div>
  );
}

import { useTranslation } from 'react-i18next';
import { uiLanguage } from '@/i18n';
import { FERTILIZER_MATERIALS, FERTILIZER_TYPES } from '@/catalog/fertilizer';
import { fertilizerEffect, EXTRA_FERTILIZER_MATERIALS, EXTRA_FERTILIZER_TYPES, resolveExtraCropLocale } from '@/catalog/cropPlantingLocales';

export function useFertilizerLabels() {
  const { t, i18n } = useTranslation();
  const lang = uiLanguage(i18n.language);
  const isZh = lang.toLowerCase().startsWith('zh');
  const extraCropLocale = resolveExtraCropLocale(lang);
  const pickLoc = <T,>(zh: T, en: T, vi: T): T => (lang === 'vi-VN' ? vi : isZh ? zh : en);
  const fertName = (ft: (typeof FERTILIZER_TYPES)[number]) =>
    extraCropLocale ? EXTRA_FERTILIZER_TYPES[extraCropLocale][ft.id].name : pickLoc(ft.zhName, ft.enName, ft.viName);
  const fertCond = (ft: (typeof FERTILIZER_TYPES)[number]) =>
    extraCropLocale ? EXTRA_FERTILIZER_TYPES[extraCropLocale][ft.id].condSummary : pickLoc(ft.condSummaryZh, ft.condSummaryEn, ft.condSummaryVi);
  const fertEffect = (ft: (typeof FERTILIZER_TYPES)[number]) =>
    fertilizerEffect(ft, lang);
  const fertPitfall = (ft: (typeof FERTILIZER_TYPES)[number]) =>
    extraCropLocale ? EXTRA_FERTILIZER_TYPES[extraCropLocale][ft.id].pitfall : pickLoc(ft.pitfallZh, ft.pitfallEn, ft.pitfallVi);
  const matName = (mat: (typeof FERTILIZER_MATERIALS)[number]) =>
    extraCropLocale ? (EXTRA_FERTILIZER_MATERIALS[extraCropLocale][mat.id]?.name ?? mat.enName) : pickLoc(mat.zhName, mat.enName, mat.viName);
  const matExamples = (mat: (typeof FERTILIZER_MATERIALS)[number]) =>
    extraCropLocale ? (EXTRA_FERTILIZER_MATERIALS[extraCropLocale][mat.id]?.examples ?? mat.examplesEn) : pickLoc(mat.examplesZh, mat.examplesEn, mat.examplesVi);
  const rankLabels = [t('cropWorkbench.rankNormal'), t('cropWorkbench.rankGood'), t('cropWorkbench.rankPurple'), t('cropWorkbench.rankGold')];
  return { t, fertName, fertCond, fertEffect, fertPitfall, matName, matExamples, rankLabels };
}

import { Grid3X3 } from 'lucide-react';
import clsx from 'clsx';
import { getColorTagDisplay, getColorTagInfo, type CropDef, type CropMutantDef } from '@/utils/cropPlanting';
import { handbookSelected } from '../handbook/HandbookUI';
import { useCropLabels } from './useCropLabels';

export type FormationId = keyof typeof formations;

const formations = {
  giant: ['empty', 'empty', 'empty', 'empty', 'center', 'crop', 'empty', 'crop', 'crop'],
  alien: ['other', 'other', 'other', 'crop', 'center', 'crop', 'other', 'other', 'other'],
  king: ['empty', 'empty', 'empty', 'empty', 'seed', 'giant', 'empty', 'alien', 'empty'],
  radiant: ['color', 'color', 'color', 'color', 'king', 'giantShort', 'color', 'alienShort', 'empty'],
} as const;

export function FormationGuide({ selectedCrop, selectedMutant, formationId, onSelect }: {
  selectedCrop: CropDef; selectedMutant: CropMutantDef;
  formationId: FormationId;
  onSelect: (id: FormationId) => void;
}) {
  const { t, lang, cropName } = useCropLabels();
  const primaryTag = selectedMutant?.colorTags[0] ?? '变异红';
  const tagMeta = getColorTagInfo(primaryTag);
  const name = cropName(selectedCrop);
  const cropLabel = <span className="max-w-full line-clamp-2 break-words text-micro leading-tight" data-mp-tooltip={name}>
    {lang.startsWith('zh') ? name.slice(0, 2) : name}
  </span>;
  const labels = {
    crop: cropLabel, center: cropLabel,
    other: t('cropWorkbench.otherCropShort'),
    giant: t('cropWorkbench.cellGiant'),
    alien: t('cropWorkbench.cellAlien'),
    empty: t('cropWorkbench.cellEmpty'),
    seed: t('cropWorkbench.cellPending'),
    king: t('cropWorkbench.cellKingShort'),
    giantShort: t('cropWorkbench.cellGiantShort'),
    alienShort: t('cropWorkbench.cellAlienShort'),
    color: <span className="rounded bg-bg-primary px-1 text-caption leading-tight text-text-primary">
      {getColorTagDisplay(primaryTag).replace(/^(?:变异|變異|Mutant\s+|変異|변이\s+|Đột biến\s+)/, '')}
    </span>,
  };

  return (
    <div className="mp-surface p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Grid3X3 className="h-4 w-4 text-accent" />
        <h3 className="text-sm font-semibold text-text-primary">
          {t('cropWorkbench.formationsTitle')}
        </h3>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        {(
          [
            { id: 'giant', label: t('cropWorkbench.formGiant') },
            { id: 'alien', label: t('cropWorkbench.formAlien') },
            { id: 'king', label: t('cropWorkbench.formKing') },
            { id: 'radiant', label: t('cropWorkbench.formRadiant') },
          ] as const
        ).map((f) => (
          <button
            key={f.id}
            aria-pressed={formationId === f.id}
            type="button"
            onClick={() => onSelect(f.id)}
            className={clsx(
              'rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors',
              formationId === f.id
                ? handbookSelected
                : 'border-border bg-bg-secondary text-text-secondary hover:text-text-primary',
            )}
          >
            {f.label}
          </button>
        ))}
      </div>
      <div className="mx-auto grid max-w-[230px] grid-cols-3 gap-1.5">
        {formations[formationId].map((cell, i) => (
          <div
            key={i}
            data-mp-tooltip={cell === 'seed' || cell === 'king' ? t('cropWorkbench.cellPendingTip') : undefined}
            className={clsx(
              'aspect-square rounded-lg border flex items-center justify-center text-xs font-bold text-center px-1 text-text-primary',
              cell === 'empty' ? 'border-dashed border-border bg-bg-secondary/50 text-text-secondary'
                : cell === 'king' || cell === 'seed' || cell === 'center' ? 'border-accent bg-accent/20'
                : cell === 'other' || cell === 'alien' || cell === 'alienShort' ? 'border-warning/45 bg-warning/15'
                : cell === 'color' ? 'border-black/15'
                : 'border-success/40 bg-success/15',
            )}
            style={cell === 'color' ? { backgroundColor: tagMeta.bg } : undefined}
          >
            {labels[cell]}
          </div>
        ))}
      </div>
      <p className="text-xs text-text-secondary leading-relaxed">
        {formationId === 'giant' && t('cropWorkbench.formGiantDesc')}
        {formationId === 'alien' && t('cropWorkbench.formAlienDesc')}
        {formationId === 'king' && t('cropWorkbench.formKingDesc')}
        {formationId === 'radiant' &&
          t('cropWorkbench.formRadiantDesc', {
            count: selectedMutant?.tagThreshold ?? 2,
            tag: getColorTagDisplay(primaryTag),
          })}
      </p>
    </div>
  );
}

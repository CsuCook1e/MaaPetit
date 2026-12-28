import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type { CreatureConditionDimension } from '@/utils/handbookCreatures';
import {
  ALL_EXCLUDE_DIMENSIONS,
  applyConditionExclusionToggle,
  applyConditionSelection,
  clearConditionExclusions,
  countCreatureExclusions,
  getCreatureExclusions,
  type CreatureConditionState,
} from '@/utils/creatureConditionFilters';

export function useCreatureConditionControls<T extends CreatureConditionState>({
  state,
  setState,
  dimensions = ALL_EXCLUDE_DIMENSIONS,
  onMutate,
}: {
  state: T;
  setState: Dispatch<SetStateAction<T>>;
  dimensions?: readonly CreatureConditionDimension[];
  onMutate?: () => void;
}) {
  const [excludeOpen, setExcludeOpen] = useState(false);

  const activeExclusions = useMemo(
    () => getCreatureExclusions(state, dimensions),
    [state, dimensions],
  );
  const exclusionCount = countCreatureExclusions(activeExclusions);

  function selectCondition(dimension: CreatureConditionDimension, value: string) {
    setState((previous) => applyConditionSelection(previous, dimension, value));
    onMutate?.();
  }

  function toggleExclude(dimension: CreatureConditionDimension, value: string) {
    if (!dimensions.includes(dimension)) return;
    setState((previous) => applyConditionExclusionToggle(previous, dimension, value));
    onMutate?.();
  }

  function clearExclusions() {
    setState(clearConditionExclusions);
    onMutate?.();
  }

  return {
    excludeOpen,
    toggleExcludeOpen: () => setExcludeOpen((open) => !open),
    activeExclusions,
    exclusionCount,
    dimensions,
    selectCondition,
    toggleExclude,
    clearExclusions,
  };
}

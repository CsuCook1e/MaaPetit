import { describe, expect, it } from 'vitest';
import { initializeNestedOptionsForChange } from '@/stores/helpers';
import type { OptionDefinition, OptionValue } from '@/types/interface';

describe('initializeNestedOptionsForChange', () => {
  it('preserves already-set shared descendant options when initializing a new child', () => {
    const allOptions: Record<string, OptionDefinition> = {
      parent: {
        type: 'select',
        default_case: 'off',
        cases: [
          { name: 'off' },
          { name: 'on', option: ['child'] },
        ],
      },
      child: {
        type: 'switch',
        default_case: 'Yes',
        cases: [
          { name: 'Yes', option: ['shared', 'childOnly'] },
          { name: 'No' },
        ],
      },
      shared: {
        type: 'input',
        inputs: [{ name: 'count', default: '1' }],
      },
      childOnly: {
        type: 'input',
        inputs: [{ name: 'label', default: 'abc' }],
      },
    };

    const targetValues: Record<string, OptionValue> = {
      parent: { type: 'select', caseName: 'on' },
      shared: { type: 'input', values: { count: '99' } },
    };

    initializeNestedOptionsForChange('parent', targetValues.parent, allOptions, targetValues);

    expect(targetValues.child).toEqual({ type: 'switch', value: true });
    expect(targetValues.shared).toEqual({ type: 'input', values: { count: '99' } });
    expect(targetValues.childOnly).toEqual({ type: 'input', values: { label: 'abc' } });
  });

  it('initializes missing grandchild options under an already-present child using its existing selection', () => {
    const allOptions: Record<string, OptionDefinition> = {
      parent: {
        type: 'switch',
        default_case: 'No',
        cases: [
          { name: 'Yes', option: ['child'] },
          { name: 'No' },
        ],
      },
      child: {
        type: 'select',
        default_case: 'defaultBranch',
        cases: [
          { name: 'defaultBranch', option: ['defaultLeaf'] },
          { name: 'customBranch', option: ['customLeaf', 'sharedLeaf'] },
        ],
      },
      defaultLeaf: {
        type: 'input',
        inputs: [{ name: 'mode', default: 'd' }],
      },
      customLeaf: {
        type: 'input',
        inputs: [{ name: 'mode', default: 'c' }],
      },
      sharedLeaf: {
        type: 'switch',
        default_case: 'Yes',
        cases: [{ name: 'Yes' }, { name: 'No' }],
      },
    };

    const targetValues: Record<string, OptionValue> = {
      parent: { type: 'switch', value: true },
      child: { type: 'select', caseName: 'customBranch' },
      sharedLeaf: { type: 'switch', value: false },
    };

    initializeNestedOptionsForChange('parent', targetValues.parent, allOptions, targetValues);

    expect(targetValues.child).toEqual({ type: 'select', caseName: 'customBranch' });
    expect(targetValues.customLeaf).toEqual({ type: 'input', values: { mode: 'c' } });
    expect(targetValues.sharedLeaf).toEqual({ type: 'switch', value: false });
    expect(targetValues.defaultLeaf).toBeUndefined();
  });

  it('handles direct and indirect option cycles without infinite loops or overwriting parent', () => {
    const allOptions: Record<string, OptionDefinition> = {
      parent: {
        type: 'select',
        default_case: 'idle',
        cases: [
          { name: 'idle' },
          { name: 'active', option: ['child'] },
        ],
      },
      child: {
        type: 'switch',
        default_case: 'Yes',
        cases: [
          { name: 'Yes', option: ['grandchild', 'parent'] },
          { name: 'No' },
        ],
      },
      grandchild: {
        type: 'switch',
        default_case: 'Yes',
        cases: [
          { name: 'Yes', option: ['child', 'leaf'] },
          { name: 'No' },
        ],
      },
      leaf: {
        type: 'input',
        inputs: [{ name: 'n', default: '42' }],
      },
    };

    // Intentionally omit parent from targetValues to verify visited guards parent too.
    const targetValues: Record<string, OptionValue> = {};
    const newParentValue: OptionValue = { type: 'select', caseName: 'active' };

    initializeNestedOptionsForChange('parent', newParentValue, allOptions, targetValues);

    expect(targetValues.parent).toBeUndefined();
    expect(targetValues.child).toEqual({ type: 'switch', value: true });
    expect(targetValues.grandchild).toEqual({ type: 'switch', value: true });
    expect(targetValues.leaf).toEqual({ type: 'input', values: { n: '42' } });
  });
});

/** One text, a newline or a comma between shop item names (neutral layer; shared by services and the aggregator feature). */
export const splitShopItemNames = (value: string) => [...new Set(value.split(/[\n,，]+/).map(v => v.trim()).filter(Boolean))];

/** Host access for the market share picture OCR (features must go through this service). */
import { invoke } from '@tauri-apps/api/core';
import type { OcrBoxDto } from './marketImageParse';

export interface MarketImageOcrResult {
  width: number;
  height: number;
  boxes: OcrBoxDto[];
  slots: OcrBoxDto[][];
}

export function marketImageOcr(imageB64: string, rois: [number, number, number, number][] | null): Promise<MarketImageOcrResult> {
  return invoke<MarketImageOcrResult>('aggregator_market_image_ocr', { imageB64, rois });
}

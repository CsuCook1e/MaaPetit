//! Decode a user-uploaded market share picture and run the shared PaddleOCR
//! engine over it (full image or per-slot ROIs), returning raw text boxes.
//! All structuring/validation lives client-side; this module stays rule-free.

use std::sync::Arc;

use base64::Engine;
use maa_framework::buffer::MaaImageBuffer;
use serde::{Deserialize, Serialize};

use super::shop_ocr::{ensure_ocr_tasker, run_ocr_on_roi, OcrBox, ERR_MAA_UNAVAILABLE};
use super::types::MaaState;

const MAX_ENCODED: usize = 16 * 1024 * 1024;
const MAX_PIXELS: u64 = 40_000_000;
const MAX_IMAGE_DIM: u32 = 8_000;
const MAX_ALLOC: u64 = 64 * 1024 * 1024;
const MAX_ROIS: usize = 80;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketOcrBox {
    pub text: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub score: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketImageOcrResult {
    pub width: i32,
    pub height: i32,
    pub boxes: Vec<MarketOcrBox>,
    pub slots: Vec<Vec<MarketOcrBox>>,
}

fn to_dto(b: &OcrBox) -> MarketOcrBox {
    MarketOcrBox {
        text: b.text.clone(),
        x: b.x,
        y: b.y,
        w: b.w,
        h: b.h,
        score: b.score,
    }
}

pub fn check_encoded_size(len: usize) -> Result<(), String> {
    if len > MAX_ENCODED {
        Err("image too large".into())
    } else {
        Ok(())
    }
}

pub fn check_b64_size(len: usize) -> Result<(), String> {
    // base64 inflates 4/3; +64 covers padding and line-break slack
    if len > MAX_ENCODED / 3 * 4 + 64 {
        Err("image too large".into())
    } else {
        Ok(())
    }
}

pub fn decode_to_bgr(bytes: &[u8]) -> Result<(i32, i32, Vec<u8>), String> {
    // Decoder-level limits guard against decompression bombs before allocation;
    // MAX_PIXELS below stays as a backstop for decoders that ignore them.
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut limits = image::Limits::no_limits();
    limits.max_image_width = Some(MAX_IMAGE_DIM);
    limits.max_image_height = Some(MAX_IMAGE_DIM);
    limits.max_alloc = Some(MAX_ALLOC);
    reader.limits(limits);
    let img = reader.decode().map_err(|e| e.to_string())?;
    let (w, h) = (img.width(), img.height());
    if (w as u64) * (h as u64) > MAX_PIXELS {
        return Err("image dimensions too large".into());
    }
    let mut rgb = img.to_rgb8().into_raw();
    for px in rgb.as_chunks_mut::<3>().0 {
        px.swap(0, 2);
    }
    Ok((w as i32, h as i32, rgb))
}

/// Validate and clamp requested ROIs: at most MAX_ROIS regions; degenerate ones
/// (zero width/height after clamping) map to None so the caller skips inference.
pub fn plan_rois(rois: &[[i32; 4]], w: i32, h: i32) -> Result<Vec<Option<[i32; 4]>>, String> {
    if rois.len() > MAX_ROIS {
        return Err("too many regions".into());
    }
    Ok(rois
        .iter()
        .map(|r| {
            let c = clamp_roi(*r, w, h);
            if c[2] <= 0 || c[3] <= 0 {
                None
            } else {
                Some(c)
            }
        })
        .collect())
}

pub fn clamp_roi(roi: [i32; 4], w: i32, h: i32) -> [i32; 4] {
    let x = roi[0].clamp(0, w);
    let y = roi[1].clamp(0, h);
    let rw = roi[2].clamp(0, w - x);
    let rh = roi[3].clamp(0, h - y);
    [x, y, rw, rh]
}

fn to_buffer(w: i32, h: i32, bgr: &[u8]) -> Result<MaaImageBuffer, String> {
    let mut buf = MaaImageBuffer::new().map_err(|e| e.to_string())?;
    // Safe wrapper over MaaImageBufferSetRawData with CV_8UC3, same call as
    // the hdr controller_proxy precedent.
    buf.set(bgr, w, h).map_err(|e| e.to_string())?;
    Ok(buf)
}

pub async fn aggregator_market_image_ocr_impl(
    state: &Arc<MaaState>,
    image_b64: String,
    rois: Option<Vec<[i32; 4]>>,
) -> Result<MarketImageOcrResult, String> {
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        state
            .library
            .ensure_loaded()
            .map_err(|_| ERR_MAA_UNAVAILABLE.to_string())?;
        check_b64_size(image_b64.len())?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(image_b64.as_bytes())
            .map_err(|_| "invalid base64".to_string())?;
        check_encoded_size(bytes.len())?;
        let (w, h, bgr) = decode_to_bgr(&bytes)?;
        let image = to_buffer(w, h, &bgr)?;
        let tasker = ensure_ocr_tasker(&state)?;
        match rois {
            None => {
                let boxes = run_ocr_on_roi(&tasker, &image, [0, 0, w, h])?
                    .iter()
                    .map(to_dto)
                    .collect();
                Ok(MarketImageOcrResult {
                    width: w,
                    height: h,
                    boxes,
                    slots: vec![],
                })
            }
            Some(rs) => {
                let plan = plan_rois(&rs, w, h)?;
                let mut slots = Vec::with_capacity(plan.len());
                for r in plan {
                    match r {
                        None => slots.push(vec![]),
                        Some(roi) => {
                            let boxes = run_ocr_on_roi(&tasker, &image, roi)?
                                .iter()
                                .map(to_dto)
                                .collect();
                            slots.push(boxes);
                        }
                    }
                }
                Ok(MarketImageOcrResult {
                    width: w,
                    height: h,
                    boxes: vec![],
                    slots,
                })
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_png_to_bgr_buffer_dims() {
        let img = image::RgbImage::from_pixel(4, 3, image::Rgb([10, 20, 30]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let (w, h, bgr) = decode_to_bgr(&png).unwrap();
        assert_eq!((w, h), (4, 3));
        assert_eq!(bgr.len(), 4 * 3 * 3);
        assert_eq!(&bgr[0..3], &[30, 20, 10]); // BGR order
    }

    #[test]
    fn rejects_oversize_base64_before_decode() {
        assert!(check_b64_size(MAX_ENCODED / 3 * 4 + 65).is_err());
        assert!(check_b64_size(1024).is_ok());
    }

    #[test]
    fn rejects_oversize_and_garbage() {
        assert!(decode_to_bgr(b"not an image").is_err());
        let big = vec![0u8; 16 * 1024 * 1024 + 1];
        assert!(check_encoded_size(big.len()).is_err());
    }

    #[test]
    fn clamps_roi_to_image_bounds() {
        assert_eq!(clamp_roi([-10, -5, 100, 100], 40, 30), [0, 0, 40, 30]);
        assert_eq!(clamp_roi([10, 10, 500, 500], 40, 30), [10, 10, 30, 20]);
    }

    #[test]
    fn plans_rois_with_cap_and_empty_skip() {
        // cap: 81 regions rejected before any inference
        let many = vec![[0, 0, 10, 10]; MAX_ROIS + 1];
        assert!(plan_rois(&many, 100, 100).is_err());
        // degenerate regions clamp to empty and are skipped (None), order preserved
        let plan = plan_rois(&[[0, 0, 10, 10], [95, 95, 50, 50], [200, 200, 5, 5]], 100, 100).unwrap();
        assert_eq!(plan[0], Some([0, 0, 10, 10]));
        assert_eq!(plan[1], Some([95, 95, 5, 5]));
        assert_eq!(plan[2], None);
    }
}

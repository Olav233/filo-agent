//! Build a bounded model view of images without changing the conversation or journal.
use std::{collections::VecDeque, io::Cursor, sync::Mutex};

use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageReader, Limits, codecs::jpeg::JpegEncoder, imageops::FilterType};
use sha2::{Digest, Sha256};

use crate::{ChatMessage, Image, InputContent, ModelError, ModelRequest};

const MIB: usize = 1024 * 1024;
const PREVIEW_BYTES: usize = 200 * 1024;
const OMITTED: &str =
    "[image omitted: unavailable or over model budget; request a smaller region if needed]";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Browser,
    Computer,
    Other,
}

// Only browser previews are cached. Retain at most 16 small results per client,
// never the original. The cache key is independent of provider and conversation
// because the browser preview policy is identical across routes.
#[derive(Default)]
pub(crate) struct PreviewCache(Mutex<VecDeque<([u8; 32], Image)>>);

impl PreviewCache {
    fn preview(&self, original: &Image) -> Option<Image> {
        let key: [u8; 32] = Sha256::new()
            .chain_update(original.mime_type.as_bytes())
            .chain_update([0])
            .chain_update(original.data.as_bytes())
            .finalize()
            .into();
        if let Some((_, image)) = self.0.lock().ok()?.iter().find(|(k, _)| k == &key) {
            return Some(image.clone());
        }
        let image = fit(original, Source::Browser, 2000, PREVIEW_BYTES)?;
        let mut items = self.0.lock().ok()?;
        if items.len() == 16 {
            items.pop_front();
        }
        items.push_back((key, image.clone()));
        Some(image)
    }
}

fn image_count(message: &ChatMessage) -> usize {
    match message {
        ChatMessage::UserParts(parts) => parts
            .iter()
            .filter(|p| matches!(p, InputContent::Image(_)))
            .count(),
        ChatMessage::Tool { images, .. } => images.len(),
        _ => 0,
    }
}

// Resolve against the preceding assistant batch, not a global ID map. Providers
// can reuse call IDs across turns, including in sessions restored from disk.
fn sources(messages: &[ChatMessage]) -> Vec<Source> {
    let mut batch = &[][..];
    messages
        .iter()
        .map(|message| {
            match message {
                ChatMessage::Assistant { tool_calls, .. } => batch = tool_calls,
                ChatMessage::Tool { call_id, .. } => {
                    if let Some(call) = batch.iter().find(|call| &call.id == call_id) {
                        if call.name == "mcp__filo_browser__screenshot" {
                            return Source::Browser;
                        }
                        if call.name.starts_with("mcp__filo_cua__") {
                            return Source::Computer;
                        }
                    }
                }
                _ => batch = &[],
            }
            Source::Other
        })
        .collect()
}

impl ModelRequest {
    pub(crate) fn has_images(&self) -> bool {
        self.messages.iter().any(|m| image_count(m) != 0)
    }

    pub(crate) fn is_deepseek(&self) -> bool {
        self.provider.eq_ignore_ascii_case("deepseek") || self.model.starts_with("deepseek-")
    }

    pub(crate) fn prepare_images(&mut self, cache: &PreviewCache) -> Result<(), ModelError> {
        let count: usize = self.messages.iter().map(image_count).sum();
        let deepseek = self.is_deepseek();
        let mut budget = Budget {
            cache,
            remaining: 40 * MIB,
            slots: if deepseek { 600 } else { usize::MAX },
            max_edge: if deepseek && count >= 15 { 4096 } else { 8192 },
            deepseek,
        };
        budget.project(&mut self.messages)
    }
}

struct Budget<'a> {
    cache: &'a PreviewCache,
    remaining: usize,
    slots: usize,
    max_edge: u32,
    deepseek: bool,
}

impl Budget<'_> {
    fn project(&mut self, messages: &mut [ChatMessage]) -> Result<(), ModelError> {
        let sources = sources(messages);
        let current = messages
            .iter()
            .rposition(|m| matches!(m, ChatMessage::User(_) | ChatMessage::UserParts(_)));
        // Protect current attachments first, then prefer recent evidence. Do not
        // reorder messages or separate a tool result from its call.
        for i in current
            .into_iter()
            .chain((0..messages.len()).rev().filter(|i| Some(*i) != current))
        {
            match &mut messages[i] {
                ChatMessage::UserParts(parts) => {
                    for part in parts {
                        if let InputContent::Image(image) = part
                            && let Err(error) = self.include(image, Source::Other)
                        {
                            if current == Some(i) {
                                return Err(error);
                            }
                            *part = InputContent::Text(OMITTED.into());
                        }
                    }
                }
                ChatMessage::Tool { text, images, .. } => {
                    let before = images.len();
                    images.retain_mut(|image| self.include(image, sources[i]).is_ok());
                    if images.len() != before {
                        text.push('\n');
                        text.push_str(OMITTED);
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn include(&mut self, image: &mut Image, source: Source) -> Result<(), ModelError> {
        if self.slots == 0 || self.remaining == 0 {
            return Err(ModelError::MediaBudget);
        }
        if source == Source::Browser {
            *image = self.cache.preview(image).ok_or(ModelError::ImageInput)?;
        } else if self.deepseek {
            *image = fit(image, source, self.max_edge, 40 * MIB).ok_or(ModelError::ImageInput)?;
        }
        let bytes = image.data.len() + image.mime_type.len() + "data:;base64,".len();
        self.remaining = self
            .remaining
            .checked_sub(bytes)
            .ok_or(ModelError::MediaBudget)?;
        self.slots -= 1;
        Ok(())
    }
}

fn fit(original: &Image, source: Source, edge: u32, max_bytes: usize) -> Option<Image> {
    if original.data.len() > 64 * MIB {
        return None;
    }
    let bytes = STANDARD.decode(&original.data).ok()?;
    let reader = || {
        let mut reader = ImageReader::new(Cursor::new(&bytes))
            .with_guessed_format()
            .ok()?;
        let mut limits = Limits::default();
        limits.max_alloc = Some(192 * MIB as u64);
        reader.limits(limits);
        Some(reader)
    };
    let (w, h) = reader()?.into_dimensions().ok()?;
    if w.max(h) <= edge && original.data.len() <= max_bytes {
        return Some(original.clone());
    }
    // Never change the raster behind computer-action coordinates. Check the
    // decoded pixel budget before allocating a transformation buffer.
    if source == Source::Computer || u64::from(w) * u64::from(h) > 40_000_000 {
        return None;
    }
    let mut image = reader()?.decode().ok()?;
    if w.max(h) > edge {
        image = image.resize(edge, edge, FilterType::Triangle);
    }
    loop {
        let rgb = image.to_rgb8();
        for quality in [85, 68, 50] {
            let mut encoded = Vec::new();
            JpegEncoder::new_with_quality(&mut encoded, quality)
                .encode_image(&rgb)
                .ok()?;
            if encoded.len().div_ceil(3) * 4 <= max_bytes {
                return Some(Image {
                    mime_type: "image/jpeg".into(),
                    data: STANDARD.encode(encoded),
                });
            }
        }
        let next = (image.width().max(image.height()) * 3) / 4;
        if next < 256 {
            return None;
        }
        image = image.resize(next, next, FilterType::Triangle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_protects_current_attachments_then_recent_results() {
        let image = Image {
            mime_type: "image/png".into(),
            data: "YWJj".into(),
        };
        let tool = |id: &str| ChatMessage::Tool {
            call_id: id.into(),
            text: id.into(),
            images: vec![image.clone()],
            is_error: false,
        };
        let user = ChatMessage::UserParts(vec![InputContent::Image(image.clone())]);
        let mut messages = [user.clone(), tool("before"), user, tool("recent")];
        let cost = image.data_url().len();
        let mut budget = Budget {
            cache: &PreviewCache::default(),
            remaining: cost * 2,
            slots: 10,
            deepseek: false,
            max_edge: 8192,
        };
        budget.project(&mut messages).unwrap();
        assert_eq!(budget.remaining, 0);
        assert!(
            matches!(&messages[0], ChatMessage::UserParts(parts) if matches!(parts[0], InputContent::Text(_)))
        );
        assert!(
            matches!(&messages[1], ChatMessage::Tool { images, text, .. } if images.is_empty() && text.starts_with("before"))
        );
        assert!(
            matches!(&messages[2], ChatMessage::UserParts(parts) if matches!(parts[0], InputContent::Image(_)))
        );
        assert!(matches!(&messages[3], ChatMessage::Tool { images, .. } if images.len() == 1));
        budget.remaining = cost - 1;
        assert_eq!(budget.project(&mut messages), Err(ModelError::MediaBudget));
    }
}

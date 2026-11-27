use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use regex::Regex;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::models::{CoreError, CoreResult, StoredMediaRef};

pub const MAX_MEDIA_BYTES: usize = 12 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Image,
    Audio,
}

fn sniff_image(bytes: &[u8]) -> Option<(&'static str, &'static str, u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return Some(("png", "image/png", w, h));
    }
    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        let w = u16::from_le_bytes(bytes[6..8].try_into().ok()?) as u32;
        let h = u16::from_le_bytes(bytes[8..10].try_into().ok()?) as u32;
        return Some(("gif", "image/gif", w, h));
    }
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let (w, h) = parse_webp_dims(bytes).unwrap_or((0, 0));
        return Some(("webp", "image/webp", w, h));
    }
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        let (w, h) = parse_jpeg_dims(bytes).unwrap_or((0, 0));
        return Some(("jpg", "image/jpeg", w, h));
    }
    None
}

fn sniff_audio(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    // WAV: RIFF....WAVE with fmt chunk
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return Some(("wav", "audio/wav"));
    }
    // MP3: ID3 tag OR MPEG audio frame sync (11 set bits: 0xFF followed by 0xE0 mask)
    if bytes.len() >= 3 && &bytes[0..3] == b"ID3" {
        return Some(("mp3", "audio/mpeg"));
    }
    if bytes.len() >= 4 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0 {
        return Some(("mp3", "audio/mpeg"));
    }
    // OGG: OggS
    if bytes.len() >= 4 && &bytes[0..4] == b"OggS" {
        return Some(("ogg", "audio/ogg"));
    }
    // M4A/MP4 audio: ....ftyp
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return Some(("m4a", "audio/mp4"));
    }
    None
}

fn parse_webp_dims(b: &[u8]) -> Option<(u32, u32)> {
    let chunk = &b[12..16];
    if chunk == b"VP8X" && b.len() >= 30 {
        let w = 1 + (b[24] as u32 | ((b[25] as u32) << 8) | ((b[26] as u32) << 16));
        let h = 1 + (b[27] as u32 | ((b[28] as u32) << 8) | ((b[29] as u32) << 16));
        return Some((w, h));
    }
    if chunk == b"VP8 " && b.len() >= 30 {
        let w = (u16::from_le_bytes([b[26], b[27]]) & 0x3FFF) as u32;
        let h = (u16::from_le_bytes([b[28], b[29]]) & 0x3FFF) as u32;
        return Some((w, h));
    }
    if chunk == b"VP8L" && b.len() >= 25 {
        let bits = u32::from_le_bytes([b[21], b[22], b[23], b[24]]);
        let w = (bits & 0x3FFF) + 1;
        let h = ((bits >> 14) & 0x3FFF) + 1;
        return Some((w, h));
    }
    None
}

fn parse_jpeg_dims(b: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 9 < b.len() {
        if b[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < b.len() && b[i] == 0xFF {
            i += 1;
        }
        if i >= b.len() {
            break;
        }
        let marker = b[i];
        i += 1;
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && i + 7 < b.len() {
            let h = u16::from_be_bytes([b[i + 3], b[i + 4]]) as u32;
            let w = u16::from_be_bytes([b[i + 5], b[i + 6]]) as u32;
            return Some((w, h));
        }
        if marker == 0xD8 || marker == 0xD9 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > b.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([b[i], b[i + 1]]) as usize;
        if seg_len < 2 {
            break;
        }
        i += seg_len;
    }
    None
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn write_blob_atomic(media_dir: &Path, digest: &str, ext: &str, bytes: &[u8]) -> CoreResult<String> {
    fs::create_dir_all(media_dir)?;
    let file_name = format!("{}.{}", digest, ext);
    let dst = media_dir.join(&file_name);
    if !dst.exists() {
        let tmp = media_dir.join(format!(
            ".{}.{}.tmp",
            digest,
            &Uuid::new_v4().simple().to_string()[..8]
        ));
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, &dst)?;
    }
    Ok(file_name)
}

/// Store validated image bytes (PNG/JPEG/WEBP/GIF) content-addressed by SHA-256.
pub fn store_image_bytes(media_dir: &Path, bytes: &[u8]) -> CoreResult<StoredMediaRef> {
    if bytes.is_empty() {
        return Err(CoreError::Validation("图片数据为空。".into()));
    }
    if bytes.len() > MAX_MEDIA_BYTES {
        return Err(CoreError::Validation(format!(
            "单张图片超过 12 MiB 上限（当前 {:.1} MiB）。",
            bytes.len() as f64 / (1024.0 * 1024.0)
        )));
    }
    let Some((ext, mime, width, height)) = sniff_image(bytes) else {
        return Err(CoreError::Validation(
            "不支持的图片格式，仅支持 PNG、JPEG、WEBP、GIF。".into(),
        ));
    };
    let digest = sha256_hex(bytes);
    let file_name = write_blob_atomic(media_dir, &digest, ext, bytes)?;
    Ok(StoredMediaRef {
        file_name: file_name.clone(),
        uri: format!("anki-media://localhost/{}", file_name),
        sha256: digest,
        mime: mime.to_string(),
        width,
        height,
        byte_len: bytes.len(),
    })
}

/// Store validated image OR audio bytes (PNG/JPEG/WEBP/GIF/MP3/WAV/OGG/M4A) content-addressed by SHA-256.
pub fn store_media_bytes(media_dir: &Path, bytes: &[u8]) -> CoreResult<(MediaKind, StoredMediaRef)> {
    if bytes.is_empty() {
        return Err(CoreError::Validation("媒体数据为空。".into()));
    }
    if bytes.len() > MAX_MEDIA_BYTES {
        return Err(CoreError::Validation(format!(
            "单个媒体超过 12 MiB 上限（当前 {:.1} MiB）。",
            bytes.len() as f64 / (1024.0 * 1024.0)
        )));
    }
    if let Some((ext, mime, width, height)) = sniff_image(bytes) {
        let digest = sha256_hex(bytes);
        let file_name = write_blob_atomic(media_dir, &digest, ext, bytes)?;
        return Ok((
            MediaKind::Image,
            StoredMediaRef {
                file_name: file_name.clone(),
                uri: format!("anki-media://localhost/{}", file_name),
                sha256: digest,
                mime: mime.to_string(),
                width,
                height,
                byte_len: bytes.len(),
            },
        ));
    }
    if let Some((ext, mime)) = sniff_audio(bytes) {
        let digest = sha256_hex(bytes);
        let file_name = write_blob_atomic(media_dir, &digest, ext, bytes)?;
        return Ok((
            MediaKind::Audio,
            StoredMediaRef {
                file_name: file_name.clone(),
                uri: format!("anki-media://localhost/{}", file_name),
                sha256: digest,
                mime: mime.to_string(),
                width: 0,
                height: 0,
                byte_len: bytes.len(),
            },
        ));
    }
    Err(CoreError::Validation(
        "不支持的媒体格式，仅支持 PNG/JPEG/WEBP/GIF 图片及 MP3/WAV/OGG/M4A 音频。".into(),
    ))
}

/// Strict media path resolver: rejects symlinks, traversal, percent-encoding, and extra segments.
pub fn resolve_safe_media_path(media_dir: &Path, raw_candidate: &str) -> Option<PathBuf> {
    let trimmed = raw_candidate.trim().trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('%')
        || trimmed.contains('\0')
    {
        return None;
    }
    let candidate = media_dir.join(trimmed);
    let meta = fs::symlink_metadata(&candidate).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let root_real = fs::canonicalize(media_dir).ok()?;
    let file_real = fs::canonicalize(&candidate).ok()?;
    if !file_real.starts_with(&root_real) {
        return None;
    }
    Some(file_real)
}

/// Extract content-addressed `<64-hex>.<ext>` image AND audio filenames referenced in a deck's Markdown.
pub fn extract_content_addressed_media(markdown: &str) -> Vec<(String, String)> {
    let re = Regex::new(r"([a-f0-9]{64})\.(png|jpg|jpeg|webp|gif|mp3|wav|ogg|m4a)").unwrap();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for cap in re.captures_iter(markdown) {
        let sha = cap[1].to_string();
        let ext = cap[2].to_string();
        let fname = format!("{}.{}", sha, ext);
        if seen.insert(fname.clone()) {
            out.push((sha, fname));
        }
    }
    out
}

pub fn mime_from_ext(file_name: &str) -> &'static str {
    match Path::new(file_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("m4a") => "audio/mp4",
        _ => "application/octet-stream",
    }
}

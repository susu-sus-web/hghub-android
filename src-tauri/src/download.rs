use crate::media::load_segment;
use crate::net::fetch_bytes;
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes128;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufWriter, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

static DOWNLOADING: AtomicBool = AtomicBool::new(false);

struct BusyGuard;

impl Drop for BusyGuard {
    fn drop(&mut self) {
        DOWNLOADING.store(false, Ordering::SeqCst);
    }
}

enum ResolvedSource {
    Direct(Vec<u8>),
    Playlist { url: String, text: String },
}

#[derive(Clone)]
struct EncryptionSpec {
    key_url: String,
    iv: [u8; 16],
}

#[derive(Clone)]
struct SegmentTask {
    url: String,
    enc: Option<EncryptionSpec>,
}

fn absolutize(base: &str, target: &str) -> String {
    if target.starts_with("http://") || target.starts_with("https://") {
        return target.to_string();
    }
    if let Ok(b) = url::Url::parse(base) {
        if let Ok(j) = b.join(target) {
            return j.to_string();
        }
    }
    target.to_string()
}

fn hls_attributes(line: &str) -> Option<(&str, Vec<&str>)> {
    let (tag, rest) = line.split_once(':')?;
    let mut attributes = Vec::new();
    let mut quoted = false;
    let mut start = 0;
    for (i, ch) in rest.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        }
        if ch == ',' && !quoted {
            attributes.push(&rest[start..i]);
            start = i + 1;
        }
    }
    attributes.push(&rest[start..]);
    Some((tag, attributes))
}

fn parse_hex_iv(raw: &str) -> Option<[u8; 16]> {
    let hex = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))?;
    if hex.len() > 32 || hex.is_empty() {
        return None;
    }
    let padded = format!("{hex:0>32}");
    let mut out = [0u8; 16];
    for i in 0..16 {
        out[i] = u8::from_str_radix(&padded[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn decrypt_aes128_cbc(data: &[u8], key: &[u8; 16], iv: &[u8; 16]) -> Result<Vec<u8>, String> {
    if data.is_empty() || data.len() % 16 != 0 {
        return Err("加密分片长度无效".to_string());
    }
    let cipher = Aes128::new_from_slice(key).map_err(|_| "AES 密钥初始化失败".to_string())?;
    let mut prev = *iv;
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.chunks(16) {
        let mut ct = [0u8; 16];
        ct.copy_from_slice(chunk);
        let mut block = ct;
        cipher.decrypt_block((&mut block).into());
        for i in 0..16 {
            out.push(block[i] ^ prev[i]);
        }
        prev = ct;
    }
    let pad = *out.last().unwrap_or(&0) as usize;
    if pad > 0 && pad <= 16 && out.len() >= pad && out[out.len() - pad..].iter().all(|b| *b as usize == pad) {
        out.truncate(out.len() - pad);
    }
    Ok(out)
}

async fn resolve_source(initial_url: &str) -> Result<ResolvedSource, String> {
    let mut cur_url = initial_url.to_string();
    for _ in 0..4 {
        let (ctype, bytes) = fetch_bytes(&cur_url).await?;
        let starts_m3u = bytes.starts_with(b"#EXTM3U") || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U");
        let ctype_m3u = ctype
            .as_deref()
            .is_some_and(|t| t.to_ascii_lowercase().contains("mpegurl"));
        if !starts_m3u && !ctype_m3u {
            return Ok(ResolvedSource::Direct(bytes));
        }
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| "播放列表文本编码无效".to_string())?
            .trim_start_matches('\u{feff}')
            .to_string();
        if text.contains("#EXT-X-STREAM-INF:") {
            let mut variants: Vec<(u64, String)> = Vec::new();
            let mut pending_bw: Option<u64> = None;
            for raw in text.lines() {
                let line = raw.trim();
                if line.is_empty() {
                    continue;
                }
                if line.starts_with("#EXT-X-STREAM-INF:") {
                    let mut bw = 1u64;
                    if let Some((_, attrs)) = hls_attributes(line) {
                        for attr in attrs {
                            if let Some((k, v)) = attr.split_once('=') {
                                if k.trim().eq_ignore_ascii_case("BANDWIDTH") {
                                    if let Ok(parsed) = v.trim().parse::<u64>() {
                                        bw = parsed;
                                    }
                                }
                            }
                        }
                    }
                    pending_bw = Some(bw);
                } else if !line.starts_with('#') {
                    if let Some(bw) = pending_bw.take() {
                        variants.push((bw, absolutize(&cur_url, line)));
                    }
                }
            }
            if let Some((_, best_url)) = variants.into_iter().max_by_key(|(bw, _)| *bw) {
                cur_url = best_url;
                continue;
            }
        }
        return Ok(ResolvedSource::Playlist { url: cur_url, text });
    }
    Err("播放列表嵌套层级过深".to_string())
}

fn parse_media_playlist(base_url: &str, text: &str) -> Result<Vec<SegmentTask>, String> {
    let mut media_seq: u128 = 0;
    let mut cur_key: Option<(String, Option<[u8; 16]>)> = None;
    let mut seg_index: u128 = 0;
    let mut tasks = Vec::new();

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if let Ok(n) = rest.trim().parse::<u128>() {
                media_seq = n;
            }
            continue;
        }
        if line.starts_with("#EXT-X-KEY:") {
            if let Some((_, attrs)) = hls_attributes(line) {
                let mut method = "";
                let mut uri_val: Option<String> = None;
                let mut iv_val: Option<String> = None;
                for attr in attrs {
                    if let Some((k, v)) = attr.split_once('=') {
                        let key_name = k.trim();
                        let val = v.trim();
                        if key_name.eq_ignore_ascii_case("METHOD") {
                            method = val.trim_matches('"');
                        } else if key_name.eq_ignore_ascii_case("URI") {
                            uri_val = Some(val.trim_matches('"').to_string());
                        } else if key_name.eq_ignore_ascii_case("IV") {
                            iv_val = Some(val.trim_matches('"').to_string());
                        }
                    }
                }
                if method.eq_ignore_ascii_case("NONE") {
                    cur_key = None;
                } else if method.eq_ignore_ascii_case("AES-128") {
                    if let Some(u) = uri_val {
                        let full = absolutize(base_url, &u);
                        let iv = iv_val.and_then(|s| parse_hex_iv(&s));
                        cur_key = Some((full, iv));
                    }
                }
            }
            continue;
        }
        if line.starts_with("#EXT-X-MAP:") {
            if let Some((_, attrs)) = hls_attributes(line) {
                for attr in attrs {
                    if let Some((k, v)) = attr.split_once('=') {
                        if k.trim().eq_ignore_ascii_case("URI") {
                            let map_url = absolutize(base_url, v.trim().trim_matches('"'));
                            let enc = cur_key.as_ref().map(|(ku, iv_opt)| EncryptionSpec {
                                key_url: ku.clone(),
                                iv: iv_opt.unwrap_or_else(|| media_seq.to_be_bytes()),
                            });
                            tasks.push(SegmentTask { url: map_url, enc });
                        }
                    }
                }
            }
            continue;
        }
        if !line.starts_with('#') {
            let seg_url = absolutize(base_url, line);
            let seq = media_seq + seg_index;
            seg_index += 1;
            let enc = cur_key.as_ref().map(|(ku, iv_opt)| EncryptionSpec {
                key_url: ku.clone(),
                iv: iv_opt.unwrap_or_else(|| seq.to_be_bytes()),
            });
            tasks.push(SegmentTask { url: seg_url, enc });
        }
    }

    if tasks.is_empty() {
        return Err("播放列表中未找到可用视频分片".to_string());
    }
    Ok(tasks)
}

fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "HGhub_video".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn detect_container(head: &[u8]) -> (&'static str, &'static str) {
    if head.len() >= 8 && &head[4..8] == b"ftyp" {
        ("mp4", "video/mp4")
    } else {
        ("ts", "video/mp2t")
    }
}

#[cfg(target_os = "android")]
fn trigger_android_save_dialog(file_path: &str, file_name: &str, mime_type: &str) -> Result<(), String> {
    let ctx = ndk_context::android_context();
    let vm_ptr = ctx.vm();
    let activity_ptr = ctx.context();
    if vm_ptr.is_null() || activity_ptr.is_null() {
        return Err("Android 上下文未就绪".to_string());
    }
    unsafe {
        let vm = jni::JavaVM::from_raw(vm_ptr.cast()).map_err(|e| e.to_string())?;
        let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
        let activity = jni::objects::JObject::from_raw(activity_ptr.cast());
        let j_path = env.new_string(file_path).map_err(|e| e.to_string())?;
        let j_name = env.new_string(file_name).map_err(|e| e.to_string())?;
        let j_mime = env.new_string(mime_type).map_err(|e| e.to_string())?;
        let res = env.call_method(
            &activity,
            "saveFileToCloud",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V",
            &[
                jni::objects::JValue::Object(j_path.as_ref()),
                jni::objects::JValue::Object(j_name.as_ref()),
                jni::objects::JValue::Object(j_mime.as_ref()),
            ],
        );
        if res.is_err() {
            let _ = env.exception_clear();
            return Err("拉起系统保存面板失败".to_string());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn download_video(app: AppHandle, url: String, title: String) -> Result<Value, String> {
    if DOWNLOADING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("已有视频正在下载中，请稍候".to_string());
    }
    let _guard = BusyGuard;

    #[cfg(target_os = "android")]
    let out_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("exports");

    #[cfg(not(target_os = "android"))]
    let out_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| e.to_string())?
        .join("HGhub");

    std::fs::create_dir_all(&out_dir).map_err(|e| format!("创建目录失败: {e}"))?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tmp_path = out_dir.join(format!("dl_{stamp}.part"));

    let _ = app.emit("download-progress", json!({ "pct": 2, "done": 0, "total": 1 }));

    let mut head_bytes: Vec<u8> = Vec::new();
    match resolve_source(&url).await? {
        ResolvedSource::Direct(bytes) => {
            if bytes.is_empty() {
                return Err("下载到的视频内容为空".to_string());
            }
            let take = bytes.len().min(16);
            head_bytes.extend_from_slice(&bytes[..take]);
            std::fs::write(&tmp_path, &bytes).map_err(|e| format!("写入文件失败: {e}"))?;
            let _ = app.emit("download-progress", json!({ "pct": 100, "done": 1, "total": 1 }));
        }
        ResolvedSource::Playlist { url: pl_url, text } => {
            let tasks = parse_media_playlist(&pl_url, &text)?;
            let mut key_urls = HashSet::new();
            for t in &tasks {
                if let Some(enc) = &t.enc {
                    key_urls.insert(enc.key_url.clone());
                }
            }
            let mut key_map: HashMap<String, [u8; 16]> = HashMap::new();
            for ku in key_urls {
                let (_, kb) = load_segment(&ku).await?;
                if kb.len() != 16 {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Err(format!("AES 密钥长度异常 ({} 字节)", kb.len()));
                }
                let mut arr = [0u8; 16];
                arr.copy_from_slice(&kb);
                key_map.insert(ku, arr);
            }
            let keys = Arc::new(key_map);
            let total = tasks.len();
            let mut done = 0usize;

            let file = std::fs::File::create(&tmp_path).map_err(|e| format!("创建临时文件失败: {e}"))?;
            let mut writer = BufWriter::with_capacity(256 * 1024, file);

            for batch in tasks.chunks(6) {
                let mut handles = Vec::with_capacity(batch.len());
                for seg in batch {
                    let seg_clone = seg.clone();
                    let keys_clone = keys.clone();
                    handles.push(tokio::spawn(async move {
                        let (_, raw) = load_segment(&seg_clone.url).await?;
                        if let Some(enc) = &seg_clone.enc {
                            let key = keys_clone
                                .get(&enc.key_url)
                                .ok_or_else(|| "缺少分片密钥".to_string())?;
                            decrypt_aes128_cbc(&raw, key, &enc.iv)
                        } else {
                            Ok(raw.as_ref().clone())
                        }
                    }));
                }

                for h in handles {
                    let data = match h.await {
                        Ok(Ok(buf)) => buf,
                        Ok(Err(e)) => {
                            let _ = std::fs::remove_file(&tmp_path);
                            return Err(e);
                        }
                        Err(e) => {
                            let _ = std::fs::remove_file(&tmp_path);
                            return Err(format!("分片任务异常: {e}"));
                        }
                    };
                    if head_bytes.len() < 16 && !data.is_empty() {
                        let need = (16 - head_bytes.len()).min(data.len());
                        head_bytes.extend_from_slice(&data[..need]);
                    }
                    if let Err(e) = writer.write_all(&data) {
                        let _ = std::fs::remove_file(&tmp_path);
                        return Err(format!("写入分片失败: {e}"));
                    }
                    done += 1;
                }

                let pct = ((done * 100) / total).min(100) as u32;
                let _ = app.emit(
                    "download-progress",
                    json!({ "pct": pct, "done": done, "total": total }),
                );
            }

            if let Err(e) = writer.flush() {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!("刷新缓存失败: {e}"));
            }
        }
    }

    let (ext, mime) = detect_container(&head_bytes);
    let safe_base = sanitize_filename(&title);
    let file_name = format!("{safe_base}.{ext}");
    let final_path = out_dir.join(&file_name);
    if final_path.exists() {
        let _ = std::fs::remove_file(&final_path);
    }
    std::fs::rename(&tmp_path, &final_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("生成最终文件失败: {e}")
    })?;

    let final_path_str = final_path.to_string_lossy().to_string();

    #[cfg(target_os = "android")]
    {
        if let Err(e) = trigger_android_save_dialog(&final_path_str, &file_name, mime) {
            let _ = std::fs::remove_file(&final_path);
            return Err(e);
        }
        return Ok(json!({
            "ok": true,
            "mode": "android_saf",
            "fileName": file_name
        }));
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = mime;
        Ok(json!({
            "ok": true,
            "mode": "local_file",
            "path": final_path_str,
            "fileName": file_name
        }))
    }
}

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chrono::{DateTime, Local, Utc};
use futures_util::StreamExt;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::header::{AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, LOCATION, RETRY_AFTER, USER_AGENT};
use reqwest::{Body, Client, Method, Response, StatusCode};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::backup::parse_backup_timestamp_ms;
use crate::error::{CoreError, CoreResult};
use crate::models::{RemoteBackupInfo, WebDavTestResult};

const CONTROL_TIMEOUT: Duration = Duration::from_secs(100);
const TRANSFER_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_REDIRECTS: usize = 5;
const MAX_RETRIES: usize = 2;
const CHUNK_SIZE: usize = 128 * 1024;
const PROGRESS_STEP: u64 = 64 * 1024;
const CLIENT_UA: &str = "DataManager-WebDav/2.0";

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>"#;

const SEGMENT_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

#[derive(Debug, Clone)]
pub struct WebDavEntry {
    pub name: String,
    pub href: String,
    pub length: u64,
    pub last_modified_ms: Option<i64>,
    pub is_collection: bool,
}

pub type HttpClient = Client;

pub fn build_http_client() -> CoreResult<HttpClient> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| CoreError::WebDav(format!("初始化 HTTP 客户端失败：{e}")))
}

pub struct WebDavClient {
    base_url: Url,
    auth_header: Option<String>,
    http: HttpClient,
}

impl WebDavClient {
    pub fn new(base_url: &str, username: &str, password: &str) -> CoreResult<Self> {
        Self::with_client(build_http_client()?, base_url, username, password)
    }

    pub fn with_client(
        http: HttpClient,
        base_url: &str,
        username: &str,
        password: &str,
    ) -> CoreResult<Self> {
        let normalized = normalize_base_url(base_url)?;
        let auth_header = if username.is_empty() {
            None
        } else {
            Some(format!(
                "Basic {}",
                BASE64.encode(format!("{username}:{password}").as_bytes())
            ))
        };

        Ok(Self {
            base_url: normalized,
            auth_header,
            http,
        })
    }

    pub fn base_url(&self) -> &str {
        self.base_url.as_str()
    }

    pub fn resolve_url(&self, relative_path: &str, as_collection: bool) -> CoreResult<Url> {
        let mut s = self.base_url.as_str().to_string();
        let segments = normalize_segments(relative_path);
        for (idx, seg) in segments.iter().enumerate() {
            if idx > 0 {
                s.push('/');
            }
            s.push_str(&utf8_percent_encode(seg, SEGMENT_ENCODE_SET).to_string());
        }
        if as_collection && !s.ends_with('/') {
            s.push('/');
        }
        Url::parse(&s).map_err(|e| CoreError::WebDav(format!("无效的远端地址：{e}")))
    }

    pub async fn test_connection(
        &self,
        remote_dir: &str,
        cancel: CancellationToken,
    ) -> CoreResult<WebDavTestResult> {
        let method = Method::from_bytes(b"PROPFIND").unwrap();
        let resp = self
            .send_controlled(
                self.base_url.clone(),
                "测试连接",
                CONTROL_TIMEOUT,
                &cancel,
                |client, url, auth| {
                    let mut req = client
                        .request(method.clone(), url)
                        .header("Depth", "0")
                        .header(CONTENT_TYPE, "application/xml; charset=utf-8")
                        .body(PROPFIND_BODY);
                    if let Some(a) = auth {
                        req = req.header(AUTHORIZATION, a);
                    }
                    Ok(req)
                },
            )
            .await?;

        let code = resp.status();
        if !code.is_success() && code != StatusCode::MULTI_STATUS {
            return Err(format_http_error(resp, "测试连接").await);
        }

        let dir_clean = normalize_segments(remote_dir).join("/");
        if dir_clean.is_empty() {
            return Ok(WebDavTestResult {
                connected: true,
                directory_exists: true,
                message: "连接成功（将直接保存在基地址目录）。".to_string(),
            });
        }

        let exists = self.directory_exists(&dir_clean, cancel).await?;
        let message = if exists {
            format!("连接成功，远端目录「{dir_clean}」已存在。")
        } else {
            format!("连接成功，远端目录「{dir_clean}」尚未创建（上传时将自动逐级创建）。")
        };
        Ok(WebDavTestResult {
            connected: true,
            directory_exists: exists,
            message,
        })
    }

    pub async fn directory_exists(
        &self,
        remote_dir: &str,
        cancel: CancellationToken,
    ) -> CoreResult<bool> {
        let dir_url = self.resolve_url(remote_dir, true)?;
        let method = Method::from_bytes(b"PROPFIND").unwrap();
        let resp = self
            .send_controlled(
                dir_url,
                "检查目录",
                CONTROL_TIMEOUT,
                &cancel,
                |client, url, auth| {
                    let mut req = client
                        .request(method.clone(), url)
                        .header("Depth", "0")
                        .header(CONTENT_TYPE, "application/xml; charset=utf-8")
                        .body(PROPFIND_BODY);
                    if let Some(a) = auth {
                        req = req.header(AUTHORIZATION, a);
                    }
                    Ok(req)
                },
            )
            .await?;
        let status = resp.status();
        if status.is_success() || status == StatusCode::MULTI_STATUS {
            Ok(true)
        } else if status == StatusCode::NOT_FOUND {
            Ok(false)
        } else {
            Err(format_http_error(resp, "检查目录").await)
        }
    }

    pub async fn ensure_directory(
        &self,
        remote_dir: &str,
        cancel: CancellationToken,
    ) -> CoreResult<()> {
        let segments = normalize_segments(remote_dir);
        if segments.is_empty() {
            return Ok(());
        }
        // 目录已存在时直接返回，省去逐级 PROPFIND。
        if self
            .directory_exists(&segments.join("/"), cancel.clone())
            .await?
        {
            return Ok(());
        }
        let mkcol = Method::from_bytes(b"MKCOL").unwrap();
        let mut current = String::new();
        for seg in segments {
            if !current.is_empty() {
                current.push('/');
            }
            current.push_str(&seg);
            if self.directory_exists(&current, cancel.clone()).await? {
                continue;
            }
            let url = self.resolve_url(&current, true)?;
            let resp = self
                .send_controlled(
                    url,
                    "创建远端目录",
                    CONTROL_TIMEOUT,
                    &cancel,
                    |client, u, auth| {
                        let mut req = client.request(mkcol.clone(), u);
                        if let Some(a) = auth {
                            req = req.header(AUTHORIZATION, a);
                        }
                        Ok(req)
                    },
                )
                .await?;
            let status = resp.status();
            if status.is_success() || status == StatusCode::METHOD_NOT_ALLOWED {
                continue;
            }
            return Err(format_http_error(resp, "创建远端目录").await);
        }
        Ok(())
    }

    pub async fn list_backups(
        &self,
        remote_dir: &str,
        cancel: CancellationToken,
    ) -> CoreResult<Vec<RemoteBackupInfo>> {
        let target_url = self.resolve_url(remote_dir, true)?;
        let method = Method::from_bytes(b"PROPFIND").unwrap();
        let resp = self
            .send_controlled(
                target_url.clone(),
                "列出远端备份",
                CONTROL_TIMEOUT,
                &cancel,
                |client, u, auth| {
                    let mut req = client
                        .request(method.clone(), u)
                        .header("Depth", "1")
                        .header(CONTENT_TYPE, "application/xml; charset=utf-8")
                        .body(PROPFIND_BODY);
                    if let Some(a) = auth {
                        req = req.header(AUTHORIZATION, a);
                    }
                    Ok(req)
                },
            )
            .await?;

        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(Vec::new());
        }
        if !resp.status().is_success() && resp.status() != StatusCode::MULTI_STATUS {
            return Err(format_http_error(resp, "列出远端备份").await);
        }

        let final_url = resp.url().clone();
        let xml = tokio::select! {
            _ = cancel.cancelled() => return Err(CoreError::Cancelled),
            res = tokio::time::timeout(CONTROL_TIMEOUT, resp.text()) => {
                res.map_err(|_| CoreError::WebDav("读取目录列表超时。".to_string()))?
                   .map_err(|e| CoreError::WebDav(format!("读取目录列表失败：{e}")))?
            }
        };

        let target_path = normalize_decoded_path(target_url.path());
        let final_path = normalize_decoded_path(final_url.path());
        let entries = parse_propfind_xml(&xml)?;
        let mut backups = Vec::new();
        for entry in entries {
            if entry.is_collection || entry.name.is_empty() {
                continue;
            }
            if let Ok(resolved) = final_url.join(&entry.href) {
                let rp = normalize_decoded_path(resolved.path());
                if rp == final_path || rp == target_path {
                    continue;
                }
            }
            if !entry.name.to_lowercase().ends_with(".sqlite") {
                continue;
            }
            let ts_ms = entry
                .last_modified_ms
                .or_else(|| parse_backup_timestamp_ms(&entry.name))
                .unwrap_or(0);
            let modified_at = if ts_ms > 0 {
                DateTime::<Utc>::from_timestamp_millis(ts_ms)
                    .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M:%S").to_string())
                    .unwrap_or_default()
            } else {
                "-".to_string()
            };
            backups.push(RemoteBackupInfo {
                name: entry.name,
                size_bytes: entry.length,
                modified_at,
                timestamp_ms: ts_ms,
            });
        }
        backups.sort_by_key(|a| std::cmp::Reverse(a.timestamp_ms));
        Ok(backups)
    }

    pub async fn upload_file<F>(
        &self,
        local_path: &Path,
        remote_dir: &str,
        remote_name: &str,
        cancel: CancellationToken,
        on_progress: F,
    ) -> CoreResult<()>
    where
        F: Fn(u64, Option<u64>) + Send + Sync + 'static,
    {
        self.ensure_directory(remote_dir, cancel.clone()).await?;
        let rel = combine_remote_path(remote_dir, remote_name);
        let url = self.resolve_url(&rel, false)?;
        let total = tokio::fs::metadata(local_path).await?.len();
        let path_owned = local_path.to_path_buf();
        let cb = Arc::new(on_progress);

        let stalled = Arc::new(AtomicBool::new(false));
        let transfer_cancel = cancel.child_token();
        let resp_res = self
            .send_controlled(
                url,
                "上传文件",
                Duration::from_secs(3600),
                &transfer_cancel,
                |client, u, auth| {
                    let std_file = std::fs::File::open(&path_owned)?;
                    let mut async_file = File::from_std(std_file);
                    let cancel_inner = transfer_cancel.clone();
                    let stalled_inner = Arc::clone(&stalled);
                    let cb_inner = Arc::clone(&cb);

                    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Vec<u8>, std::io::Error>>(4);
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; CHUNK_SIZE];
                        let mut sent: u64 = 0;
                        let mut last_report: u64 = 0;
                        loop {
                            if cancel_inner.is_cancelled() {
                                let _ = tx.try_send(Err(std::io::Error::new(
                                    std::io::ErrorKind::Interrupted,
                                    "cancelled",
                                )));
                                break;
                            }
                            match async_file.read(&mut buf).await {
                                Ok(0) => {
                                    cb_inner(sent, Some(total));
                                    break;
                                }
                                Ok(n) => {
                                    sent += n as u64;
                                    match tokio::time::timeout(
                                        TRANSFER_IDLE_TIMEOUT,
                                        tx.send(Ok(buf[..n].to_vec())),
                                    )
                                    .await
                                    {
                                        Ok(Ok(())) => {}
                                        Ok(Err(_)) => break,
                                        Err(_) => {
                                            stalled_inner.store(true, Ordering::SeqCst);
                                            cancel_inner.cancel();
                                            break;
                                        }
                                    }
                                    if sent - last_report >= PROGRESS_STEP {
                                        last_report = sent;
                                        cb_inner(sent, Some(total));
                                    }
                                }
                                Err(err) => {
                                    let _ = tokio::time::timeout(
                                        Duration::from_secs(2),
                                        tx.send(Err(err)),
                                    )
                                    .await;
                                    break;
                                }
                            }
                        }
                    });

                    let body_stream = tokio_stream_from_rx(rx);
                    let mut req = client
                        .put(u)
                        .header(CONTENT_LENGTH, total)
                        .header(CONTENT_TYPE, "application/octet-stream")
                        .body(Body::wrap_stream(body_stream));
                    if let Some(a) = auth {
                        req = req.header(AUTHORIZATION, a);
                    }
                    Ok(req)
                },
            )
            .await;

        if stalled.load(Ordering::SeqCst) && !cancel.is_cancelled() {
            return Err(CoreError::WebDav("上传空闲超时（60 秒无数据）。".to_string()));
        }
        let resp = resp_res?;

        if !resp.status().is_success() {
            return Err(format_http_error(resp, "上传文件").await);
        }
        Ok(())
    }

    pub async fn download_file<F>(
        &self,
        remote_dir: &str,
        remote_name: &str,
        local_path: &Path,
        cancel: CancellationToken,
        on_progress: F,
    ) -> CoreResult<()>
    where
        F: Fn(u64, Option<u64>) + Send + Sync,
    {
        if let Some(parent) = local_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let rel = combine_remote_path(remote_dir, remote_name);
        let url = self.resolve_url(&rel, false)?;

        let resp = self
            .send_controlled(url, "下载文件", CONTROL_TIMEOUT, &cancel, |client, u, auth| {
                let mut req = client.get(u);
                if let Some(a) = auth {
                    req = req.header(AUTHORIZATION, a);
                }
                Ok(req)
            })
            .await?;

        if !resp.status().is_success() {
            return Err(format_http_error(resp, "下载文件").await);
        }

        let total = resp.content_length();
        let partial = PathBuf::from(format!("{}.partial", local_path.display()));
        let _ = tokio::fs::remove_file(&partial).await;

        let write_res = async {
            let mut file = File::create(&partial).await?;
            let mut stream = resp.bytes_stream();
            let mut received: u64 = 0;
            let mut last_report: u64 = 0;

            loop {
                let next = tokio::select! {
                    _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                    item = tokio::time::timeout(TRANSFER_IDLE_TIMEOUT, stream.next()) => {
                        item.map_err(|_| CoreError::WebDav("下载空闲超时（60 秒无数据）。".to_string()))?
                    }
                };
                match next {
                    Some(Ok(chunk)) => {
                        file.write_all(&chunk).await?;
                        received += chunk.len() as u64;
                        if received - last_report >= PROGRESS_STEP {
                            last_report = received;
                            on_progress(received, total);
                        }
                    }
                    Some(Err(err)) => {
                        return Err(CoreError::WebDav(format!("下载数据流中断：{err}")));
                    }
                    None => {
                        on_progress(received, total);
                        break;
                    }
                }
            }
            file.flush().await?;
            Ok(())
        }
        .await;

        if let Err(err) = write_res {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(err);
        }
        if let Err(err) = tokio::fs::rename(&partial, local_path).await {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(err.into());
        }
        Ok(())
    }

    async fn send_controlled<F>(
        &self,
        initial_url: Url,
        action: &str,
        timeout: Duration,
        cancel: &CancellationToken,
        build: F,
    ) -> CoreResult<Response>
    where
        F: Fn(&Client, Url, Option<&str>) -> CoreResult<reqwest::RequestBuilder>,
    {
        for retry in 0..=MAX_RETRIES {
            let mut current_url = initial_url.clone();
            let mut include_auth = true;

            for redirect_count in 0..=MAX_REDIRECTS {
                if cancel.is_cancelled() {
                    return Err(CoreError::Cancelled);
                }
                let auth = if include_auth {
                    self.auth_header.as_deref()
                } else {
                    None
                };
                let req = build(&self.http, current_url.clone(), auth)?
                    .header(USER_AGENT, CLIENT_UA);

                let resp = tokio::select! {
                    _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                    res = tokio::time::timeout(timeout, req.send()) => {
                        match res {
                            Ok(Ok(r)) => r,
                            Ok(Err(e)) => {
                                if cancel.is_cancelled() {
                                    return Err(CoreError::Cancelled);
                                }
                                return Err(CoreError::WebDav(format!("{action}请求失败：{e}\n实际请求：{current_url}")));
                            }
                            Err(_) => return Err(CoreError::WebDav(format!("{action}超时。\n实际请求：{current_url}"))),
                        }
                    }
                };

                let status = resp.status().as_u16();
                if matches!(status, 301 | 302 | 303 | 307 | 308) {
                    let Some(loc) = resp.headers().get(LOCATION).and_then(|v| v.to_str().ok())
                    else {
                        return Ok(resp);
                    };
                    let next_url = current_url
                        .join(loc)
                        .map_err(|e| CoreError::WebDav(format!("重定向地址无效：{e}")))?;
                    if !matches!(next_url.scheme(), "http" | "https") {
                        return Err(CoreError::WebDav(format!("重定向到不支持的协议：{next_url}")));
                    }
                    if current_url.scheme() == "https" && next_url.scheme() == "http" {
                        return Err(CoreError::WebDav(format!(
                            "已阻止从 HTTPS 降级重定向到明文 HTTP：{next_url}"
                        )));
                    }
                    if redirect_count >= MAX_REDIRECTS {
                        return Err(CoreError::WebDav(format!(
                            "重定向次数过多（超过 {MAX_REDIRECTS} 次）。"
                        )));
                    }
                    if next_url == current_url {
                        return Ok(resp);
                    }
                    include_auth = include_auth && can_forward_auth(&current_url, &next_url);
                    current_url = next_url;
                    continue;
                }

                if matches!(status, 429 | 502 | 503 | 504) && retry < MAX_RETRIES {
                    let delay = retry_delay(&resp, retry);
                    tokio::select! {
                        _ = cancel.cancelled() => return Err(CoreError::Cancelled),
                        _ = tokio::time::sleep(delay) => {}
                    }
                    break;
                }

                return Ok(resp);
            }
        }
        Err(CoreError::WebDav(format!("{action}失败：已达到最大重试次数。")))
    }
}


fn tokio_stream_from_rx(
    rx: tokio::sync::mpsc::Receiver<Result<Vec<u8>, std::io::Error>>,
) -> impl futures_util::Stream<Item = Result<Vec<u8>, std::io::Error>> {
    futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    })
}

fn has_explicit_scheme(raw: &str) -> bool {
    let Some(pos) = raw.find("://") else {
        return false;
    };
    let mut bytes = raw[..pos].bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

/// 校验外部打开的单元格链接，仅放行 http、https 与 mailto 协议。
pub fn validate_open_url(input: &str) -> CoreResult<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(CoreError::Validation("链接不能为空。".to_string()));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(CoreError::Validation("链接包含非法控制字符。".to_string()));
    }
    let url = Url::parse(trimmed).map_err(|_| {
        CoreError::Validation("链接格式无效，仅支持完整的 http、https 或 mailto 地址。".to_string())
    })?;
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return Err(CoreError::Validation(format!(
            "出于安全限制，仅允许打开 http、https 或 mailto 链接（当前协议：{}）。",
            url.scheme()
        )));
    }
    if matches!(url.scheme(), "http" | "https") && url.host_str().is_none() {
        return Err(CoreError::Validation("链接缺少主机名。".to_string()));
    }
    Ok(url.into())
}

pub fn normalize_base_url(input: &str) -> CoreResult<Url> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err(CoreError::WebDav("地址不能为空。".to_string()));
    }
    let with_scheme = if raw.starts_with("//") {
        format!("https:{raw}")
    } else if has_explicit_scheme(raw) {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };

    let mut url = Url::parse(&with_scheme)
        .map_err(|_| CoreError::WebDav(format!("地址格式无效：{input}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(CoreError::WebDav("只支持 http 或 https 协议。".to_string()));
    }
    if url.host_str().is_none() {
        return Err(CoreError::WebDav("地址缺少主机名。".to_string()));
    }
    if !url.path().ends_with('/') {
        let p = format!("{}/", url.path());
        url.set_path(&p);
    }
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

pub fn normalize_segments(path: &str) -> Vec<String> {
    path.replace('\\', "/")
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .map(str::to_string)
        .collect()
}

pub fn combine_remote_path(dir: &str, name: &str) -> String {
    let mut parts = normalize_segments(dir);
    parts.extend(normalize_segments(name));
    parts.join("/")
}

fn normalize_decoded_path(path: &str) -> String {
    let decoded = percent_decode_str(path).decode_utf8_lossy();
    let trimmed = decoded.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_string()
    } else {
        trimmed.to_string()
    }
}

fn can_forward_auth(from: &Url, to: &Url) -> bool {
    let same_host = from
        .host_str()
        .zip(to.host_str())
        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
    if !same_host {
        return false;
    }
    if from.scheme().eq_ignore_ascii_case(to.scheme()) {
        return from.port_or_known_default() == to.port_or_known_default();
    }
    from.scheme() == "http" && to.scheme() == "https" && from.port().is_none() && to.port().is_none()
}

fn retry_delay(resp: &Response, retry_index: usize) -> Duration {
    if let Some(secs) = resp
        .headers()
        .get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        if (1..=10).contains(&secs) {
            return Duration::from_secs(secs);
        }
    }
    if retry_index == 0 {
        Duration::from_millis(500)
    } else {
        Duration::from_millis(1500)
    }
}

async fn format_http_error(resp: Response, action: &str) -> CoreError {
    let status = resp.status();
    let url = resp.url().to_string();
    let hint = match status.as_u16() {
        401 => "认证失败，请检查用户名和密码。",
        403 => "服务器拒绝访问，请检查账号权限。",
        404 if action == "上传文件" => "远端目标不存在，请检查远端目录是否已创建。",
        404 => "远端路径不存在。",
        405 => "服务器不支持该操作。",
        409 => "远端目录不存在或存在冲突。",
        423 => "远端资源已被锁定。",
        429 => "请求过于频繁，请稍后重试。",
        507 => "服务器存储空间不足。",
        c if c >= 500 => "服务器内部错误，请稍后重试。",
        _ => "",
    };
    let body = tokio::time::timeout(Duration::from_secs(5), resp.text())
        .await
        .ok()
        .and_then(Result::ok)
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty())
        .map(|s| {
            let short: String = s.chars().take(180).collect();
            format!(" 返回：{short}")
        })
        .unwrap_or_default();
    CoreError::WebDav(format!(
        "{action}失败：HTTP {}。{hint}{body}\n实际请求：{url}",
        status.as_u16()
    ))
}

fn local_name(raw: &[u8]) -> String {
    let s = String::from_utf8_lossy(raw);
    s.rsplit(':').next().unwrap_or(&s).to_ascii_lowercase()
}

fn path_eq(actual: &[String], expected: &[&str]) -> bool {
    actual.len() == expected.len() && actual.iter().zip(expected).all(|(a, b)| a == b)
}

fn propstat_status_is_ok(status: &str) -> bool {
    let trimmed = status.trim();
    if trimmed.is_empty() {
        return true;
    }
    let mut parts = trimmed.split_ascii_whitespace();
    let _version = parts.next();
    parts
        .next()
        .and_then(|code| code.parse::<u16>().ok())
        .is_some_and(|code| (200..300).contains(&code))
}

/// 解析 WebDAV PROPFIND 返回的 207 Multi-Status XML（兼容任意命名空间前缀，按层级与 2xx propstat 过滤）。
pub fn parse_propfind_xml(xml: &str) -> CoreResult<Vec<WebDavEntry>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut entries = Vec::new();
    let mut stack: Vec<String> = Vec::new();
    let mut response_depth: Option<usize> = None;

    let mut href = String::new();
    let mut href_done = false;
    let mut length: u64 = 0;
    let mut last_modified_ms: Option<i64> = None;
    let mut is_collection = false;

    let mut ps_status = String::new();
    let mut ps_length_text = String::new();
    let mut ps_last_modified_text = String::new();
    let mut ps_is_collection = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                stack.push(name);
                if response_depth.is_none() && stack.last().map(String::as_str) == Some("response") {
                    response_depth = Some(stack.len() - 1);
                    href.clear();
                    href_done = false;
                    length = 0;
                    last_modified_ms = None;
                    is_collection = false;
                    ps_status.clear();
                    ps_length_text.clear();
                    ps_last_modified_text.clear();
                    ps_is_collection = false;
                } else if let Some(d) = response_depth {
                    let rel = &stack[d..];
                    if path_eq(rel, &["response", "propstat"]) {
                        ps_status.clear();
                        ps_length_text.clear();
                        ps_last_modified_text.clear();
                        ps_is_collection = false;
                    } else if path_eq(
                        rel,
                        &["response", "propstat", "prop", "resourcetype", "collection"],
                    ) {
                        ps_is_collection = true;
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                if let Some(d) = response_depth {
                    let name = local_name(e.name().as_ref());
                    if name == "collection"
                        && path_eq(&stack[d..], &["response", "propstat", "prop", "resourcetype"])
                    {
                        ps_is_collection = true;
                    }
                }
            }
            Ok(Event::Text(e)) => {
                if let Some(d) = response_depth {
                    let rel = &stack[d..];
                    if path_eq(rel, &["response", "href"]) && !href_done {
                        href.push_str(&e.unescape().unwrap_or_default());
                    } else if path_eq(rel, &["response", "propstat", "status"]) {
                        ps_status.push_str(&e.unescape().unwrap_or_default());
                    } else if path_eq(rel, &["response", "propstat", "prop", "getcontentlength"]) {
                        ps_length_text.push_str(&e.unescape().unwrap_or_default());
                    } else if path_eq(rel, &["response", "propstat", "prop", "getlastmodified"]) {
                        ps_last_modified_text.push_str(&e.unescape().unwrap_or_default());
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = local_name(e.name().as_ref());
                if let Some(d) = response_depth {
                    let rel = &stack[d..];
                    if path_eq(rel, &["response", "href"]) {
                        if !href.is_empty() {
                            href_done = true;
                        }
                    } else if path_eq(rel, &["response", "propstat"]) {
                        if propstat_status_is_ok(&ps_status) {
                            if ps_is_collection {
                                is_collection = true;
                            }
                            if let Ok(v) = ps_length_text.trim().parse::<u64>() {
                                length = v;
                            }
                            if let Ok(st) = httpdate::parse_http_date(ps_last_modified_text.trim()) {
                                let dt: DateTime<Utc> = st.into();
                                last_modified_ms = Some(dt.timestamp_millis());
                            }
                        }
                        ps_status.clear();
                        ps_length_text.clear();
                        ps_last_modified_text.clear();
                        ps_is_collection = false;
                    } else if rel.len() == 1 && name == "response" {
                        let entry_href = std::mem::take(&mut href);
                        let is_dir = is_collection || entry_href.ends_with('/');
                        let entry_name = extract_entry_name(&entry_href);
                        entries.push(WebDavEntry {
                            name: entry_name,
                            href: entry_href,
                            length,
                            last_modified_ms,
                            is_collection: is_dir,
                        });
                        response_depth = None;
                    }
                }
                stack.pop();
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(CoreError::WebDav(format!("解析目录 XML 失败：{err}")));
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(entries)
}

fn extract_entry_name(href: &str) -> String {
    let path_part = Url::parse(href)
        .map(|u| u.path().to_string())
        .unwrap_or_else(|_| href.to_string());
    let trimmed = path_part.trim_end_matches('/');
    let raw_last = trimmed.rsplit('/').next().unwrap_or("");
    percent_decode_str(raw_last).decode_utf8_lossy().into_owned()
}

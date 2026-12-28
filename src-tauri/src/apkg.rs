// Anki desktop legacy .apkg interchange. Build a fresh collection in memory;
// never connect to a user's Anki profile or copy local scheduling history.
use rusqlite::{params, Connection, DatabaseName};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri_plugin_dialog::DialogExt;

#[derive(Deserialize)]
pub(crate) struct ExportNote {
    id: String,
    front: String,
    back: String,
    source: String,
}

fn build(deck: &str, notes: Vec<ExportNote>) -> rusqlite::Result<Vec<u8>> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("
      CREATE TABLE col(id integer primary key,crt integer,mod integer,scm integer,ver integer,dty integer,usn integer,ls integer,conf text,models text,decks text,dconf text,tags text);
      CREATE TABLE notes(id integer primary key,guid text unique,mid integer,mod integer,usn integer,tags text,flds text,sfld integer,csum integer,flags integer,data text);
      CREATE TABLE cards(id integer primary key,nid integer,did integer,ord integer,mod integer,usn integer,type integer,queue integer,due integer,ivl integer,factor integer,reps integer,lapses integer,left integer,odue integer,odid integer,flags integer,data text);
      CREATE TABLE revlog(id integer primary key,cid integer,usn integer,ease integer,ivl integer,lastIvl integer,factor integer,time integer,type integer);
      CREATE TABLE graves(usn integer,oid integer,type integer);")?;
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let now = ms / 1000;
    let mid = 1731459000161_i64;
    let digest = Sha256::digest(deck.as_bytes());
    let did = 1_700_000_000_000_i64 + u32::from_be_bytes(digest[..4].try_into().unwrap()) as i64;
    let fields: Vec<_> = ["Question", "Answer", "Source"]
        .iter()
        .enumerate()
        .map(|(ord, name)| {
            json!({
                "name":name,"ord":ord,"sticky":false,"rtl":false,"font":"Arial","size":20
            })
        })
        .collect();
    let models = json!({(mid.to_string()):{
        "id":mid,"name":"Agent Anki · 讲义","type":0,"mod":0,"usn":0,"sortf":0,"did":null,
        "flds":fields,"req":[[0,"any",[0]]],"tags":[],"vers":[],
        "css":".card{font-family:sans-serif;text-align:center;font-size:21px;line-height:1.6}img{max-width:100%;height:auto}.source{font-size:14px;opacity:.65;margin-top:18px}",
        "latexPre":"","latexPost":"","latexsvg":false,
        "tmpls":[{"name":"讲义","ord":0,"qfmt":"{{Question}}","afmt":"{{FrontSide}}<hr id=answer>{{Answer}}<div class=source>{{Source}}</div>","bqfmt":"","bafmt":"","did":null}]
    }});
    let decks = json!({(did.to_string()):{
        "id":did,"name":deck,"mod":now,"usn":0,"dyn":0,"conf":1,"desc":"","collapsed":false,
        "browserCollapsed":false,"extendNew":0,"extendRev":0,"newToday":[0,0],"lrnToday":[0,0],"revToday":[0,0],"timeToday":[0,0]
    }});
    db.execute(
        "INSERT INTO col VALUES(1,?1,?2,?2,11,0,0,0,'{\"schedVer\":2}',?3,?4,'{}','{}')",
        params![now, ms, models.to_string(), decks.to_string()],
    )?;
    for (i, n) in notes.into_iter().enumerate() {
        let key = ms + i as i64;
        let guid = format!("aa{:x}", Sha256::digest(n.id.as_bytes()));
        // Export as new notes only. Do not stamp a fresh edit time onto older content:
        // Anki's default "if newer" policy must preserve edits in the destination.
        let fields = [n.front.as_str(), &n.back, &n.source].join("\x1f");
        db.execute(
            "INSERT INTO notes VALUES(?1,?2,?3,?4,0,' agentAnki ',?5,?6,0,0,'')",
            params![key, &guid[..22], mid, 0_i64, fields, n.front],
        )?;
        db.execute(
            "INSERT INTO cards VALUES(?1,?1,?2,0,?3,0,0,0,?4,0,0,0,0,0,0,0,0,'')",
            params![key, did, now, i as i64 + 1],
        )?;
    }
    let bytes = db.serialize(DatabaseName::Main)?.to_vec();
    Ok(bytes)
}

#[tauri::command]
pub(crate) fn anki_collection(deck: String, notes: Vec<ExportNote>) -> Result<Response, String> {
    if notes.is_empty() || deck.trim().is_empty() {
        return Err("没有可导出的卡片".into());
    }
    build(&deck, notes)
        .map(Response::new)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn lecture_image(
    state: tauri::State<'_, super::AppState>,
    name: String,
) -> Result<Response, String> {
    let path = anki_core::media::resolve_safe_media_path(&state.ws.media_dir, &name)
        .ok_or("找不到讲义图片")?;
    std::fs::read(path)
        .map(Response::new)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn save_anki_package(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<bool, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("未收到卡包".into());
    };
    if !bytes.starts_with(b"PK\x03\x04") {
        return Err("卡包格式有误".into());
    }
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("Anki 卡包", &["apkg"])
        .set_file_name("讲义卡片.apkg")
        .blocking_save_file()
    else {
        return Ok(false);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("apkg"))
    {
        return Err("请使用 .apkg 文件名".into());
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                "同名卡包已存在，请换一个文件名保存。".to_string()
            } else {
                e.to_string()
            }
        })?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(e.to_string());
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_duplicate_identifiers_or_empty_deck() {
        let note = || ExportNote {
            id: "c_test".into(),
            front: "提问".into(),
            back: "答案".into(),
            source: "讲义".into(),
        };
        assert!(anki_collection(" ".into(), vec![note()]).is_err());
        assert!(build("备考", vec![note(), note()]).is_err());
        let bytes = build("备考", vec![note()]).unwrap();
        assert!(bytes.starts_with(b"SQLite format 3"));
    }
}

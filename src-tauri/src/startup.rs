use crate::{db, error::AppResult, ingestion, state::AppState};
use serde::Serialize;
use std::fs;
use std::path::Path;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupStatus {
    pub ready: bool,
    pub code: Option<String>,
    pub message: Option<String>,
}
pub struct StartupStatusState(pub StartupStatus);

#[cfg(test)]
pub fn initialize_database(data_dir: &Path) -> AppResult<AppState> {
    let (state, _) = initialize_database_with_metadata(data_dir)?;
    Ok(state)
}

pub struct StartupMetadata {
    pub lang: String,
    pub unread: i64,
    pub latest_fetch: Option<String>,
    pub palette: Option<String>,
    pub mode: Option<String>,
    pub theme: Option<String>,
    pub dark_shade: Option<String>,
}

pub fn initialize_database_with_metadata(
    data_dir: &Path,
) -> AppResult<(AppState, StartupMetadata)> {
    fs::create_dir_all(data_dir)
        .map_err(|e| crate::error::AppError::other(e.to_string()))?;
    let path = data_dir.join("papr.db");
    let conn = db::open(&path)?;
    let readers = (0..4).map(|_| db::open_reader(&path)).collect::<Result<Vec<_>, _>>()?;
    let http = ingestion::fetch::build_client_from_settings(&conn);
    let metadata = StartupMetadata {
        lang: db::get_setting(&conn, "language").ok().flatten().unwrap_or_default(),
        unread: db::count_unread(&conn).unwrap_or(0),
        latest_fetch: db::latest_fetch(&conn).ok().flatten(),
        palette: db::get_setting(&conn, "palette").ok().flatten(),
        mode: db::get_setting(&conn, "mode").ok().flatten(),
        theme: db::get_setting(&conn, "theme").ok().flatten(),
        dark_shade: db::get_setting(&conn, "dark_shade").ok().flatten(),
    };
    Ok((AppState::new(conn, readers, http), metadata))
}

#[cfg(test)]
pub fn startup_status_for_result(result: AppResult<AppState>) -> StartupStatus {
    match result {
        Ok(_) => StartupStatus {
            ready: true,
            code: None,
            message: None,
        },
        Err(_) => StartupStatus {
            ready: false,
            code: Some("database_unavailable".into()),
            message: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_data_directory_returns_safe_status() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let status = startup_status_for_result(initialize_database(file.path()));
        assert!(!status.ready);
        assert_eq!(status.code.as_deref(), Some("database_unavailable"));
        assert!(status.message.is_none());
    }

    #[tokio::test]
    async fn initializes_database_and_four_usable_readers() {
        let dir = tempfile::tempdir().unwrap();
        let state = initialize_database(dir.path()).unwrap();
        assert!(dir.path().join("papr.db").exists());
        assert_eq!(state.reader_pool_len(), 4);
        let reader = state.read().await;
        let value: i64 = reader.query_row("SELECT 1", [], |row| row.get(0)).unwrap();
        assert_eq!(value, 1);
    }
}

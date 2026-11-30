use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::manager::SessionManager;
use super::schema::{SessionLine, SessionPayload};
use crate::agent::state::QueuedInput;
use crate::config::write_file_atomic_private;
use crate::error::{AppError, AppResult};

const MAX_INPUTS: usize = 32;
const MAX_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingInput {
    run_id: String,
    anchor: Option<String>,
    input: QueuedInput,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueueFile<T> {
    version: u32,
    session_id: String,
    items: T,
}

#[derive(Debug, Clone, Default)]
pub(super) struct SessionInputQueue {
    items: Vec<PendingInput>,
    unreadable: bool,
}

pub(crate) fn queue_path(session_path: &Path) -> PathBuf {
    session_path.with_extension("queue.json")
}

impl SessionInputQueue {
    pub(super) fn load(
        path: &Path,
        session_id: &str,
        entries: &HashMap<String, usize>,
        warnings: &mut Vec<String>,
    ) -> Self {
        let input = match std::fs::File::open(queue_path(path)) {
            Ok(file) => Self::read(file, session_id, entries),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            Err(err) => Err(err.into()),
        };
        match input {
            Ok(items) => Self {
                items,
                unreadable: false,
            },
            Err(err) => {
                tracing::warn!("Could not recover pending inputs: {err}");
                warnings.push("Could not read the saved input queue. It was left intact and will not be overwritten.".into());
                Self {
                    unreadable: true,
                    ..Self::default()
                }
            }
        }
    }

    fn read(
        file: std::fs::File,
        session_id: &str,
        entries: &HashMap<String, usize>,
    ) -> AppResult<Vec<PendingInput>> {
        let mut data = Vec::new();
        file.take((MAX_BYTES + 1) as u64).read_to_end(&mut data)?;
        if data.len() > MAX_BYTES {
            return Err(AppError::Session(
                "Saved input queue exceeds its size limit".into(),
            ));
        }
        let record: QueueFile<Vec<PendingInput>> = serde_json::from_slice(&data)?;
        let mut ids = HashSet::new();
        if record.version != 1
            || record.session_id != session_id
            || record.items.len() > MAX_INPUTS
            || record.items.iter().any(|item| {
                !matches!(item.input.mode.as_str(), "steer" | "followUp")
                    || !ids.insert(&item.input.id)
            })
        {
            return Err(AppError::Session("Invalid saved input queue".into()));
        }
        Ok(record
            .items
            .into_iter()
            .filter(|item| !entries.contains_key(&item.input.id))
            .collect())
    }
}

impl SessionManager {
    fn save_input_queue(&self, items: &[PendingInput]) -> AppResult<()> {
        if self.input_queue.unreadable {
            return Err(AppError::Session(
                "The saved input queue could not be read".into(),
            ));
        }
        if items.len() > MAX_INPUTS {
            return Err(AppError::Session("The input queue is full".into()));
        }
        if self.persist {
            let bytes = serde_json::to_vec(&QueueFile {
                version: 1,
                session_id: self.header.id.clone(),
                items,
            })?;
            if bytes.len() > MAX_BYTES {
                return Err(AppError::Session(
                    "The input queue exceeds its size limit".into(),
                ));
            }
            write_file_atomic_private(&queue_path(&self.file_path), &bytes)?;
        }
        Ok(())
    }

    pub(crate) fn enqueue_input(&mut self, run_id: &str, input: QueuedInput) -> AppResult<()> {
        if !matches!(input.mode.as_str(), "steer" | "followUp")
            || self.index_by_id.contains_key(&input.id)
            || self
                .input_queue
                .items
                .iter()
                .any(|item| item.input.id == input.id)
        {
            return Err(AppError::InvalidArg("Invalid queued input".into()));
        }
        let mut next = self.input_queue.items.clone();
        next.push(PendingInput {
            run_id: run_id.into(),
            anchor: self.active_leaf_id.clone(),
            input,
        });
        self.sync_session_log()?;
        self.save_input_queue(&next)?;
        self.input_queue.items = next;
        Ok(())
    }

    fn visible_inputs(&self) -> impl Iterator<Item = (usize, &PendingInput)> {
        let active_ids: HashSet<_> = if self.input_queue.items.is_empty() {
            HashSet::new()
        } else {
            self.active_path_entries()
                .into_iter()
                .map(|entry| entry.id.as_str())
                .collect()
        };
        self.input_queue
            .items
            .iter()
            .enumerate()
            .filter(move |(_, item)| {
                !self.index_by_id.contains_key(&item.input.id)
                    && item
                        .anchor
                        .as_deref()
                        .is_none_or(|id| active_ids.contains(id))
            })
    }

    pub(crate) fn live_inputs(&self, run_id: &str) -> (Vec<QueuedInput>, Vec<QueuedInput>) {
        self.visible_inputs()
            .filter(|(_, item)| item.run_id == run_id)
            .map(|(_, item)| item.input.clone())
            .partition(|item| item.mode == "steer")
    }

    pub(crate) fn recovered_inputs(&self, active_run: Option<&str>) -> Vec<QueuedInput> {
        self.visible_inputs()
            .filter(|(_, item)| active_run != Some(item.run_id.as_str()))
            .map(|(_, item)| item.input.clone())
            .collect()
    }

    pub(crate) fn has_pending_inputs(&self) -> bool {
        self.input_queue.unreadable
            || self
                .input_queue
                .items
                .iter()
                .any(|item| !self.index_by_id.contains_key(&item.input.id))
    }

    pub(crate) fn has_live_input(&self, run_id: &str, mode: &str) -> bool {
        self.find_input(Some(run_id), Some(mode), None).is_some()
    }

    fn find_input(
        &self,
        run_id: Option<&str>,
        mode: Option<&str>,
        item_id: Option<&str>,
    ) -> Option<usize> {
        self.visible_inputs()
            .find(|(_, item)| {
                run_id.is_none_or(|id| item.run_id == id)
                    && mode.is_none_or(|mode| item.input.mode == mode)
                    && item_id.is_none_or(|id| item.input.id == id)
            })
            .map(|(index, _)| index)
    }

    pub(crate) fn consume_live_input(
        &mut self,
        run_id: &str,
        mode: &str,
    ) -> AppResult<Option<SessionLine>> {
        self.find_input(Some(run_id), Some(mode), None)
            .map(|index| self.consume_input(index))
            .transpose()
    }

    pub(crate) fn consume_recovered_input(
        &mut self,
        item_id: &str,
    ) -> AppResult<Option<SessionLine>> {
        self.find_input(None, None, Some(item_id))
            .map(|index| self.consume_input(index))
            .transpose()
    }

    fn consume_input(&mut self, index: usize) -> AppResult<SessionLine> {
        let input = self.input_queue.items[index].input.clone();
        let saved = self.append_durable_payload(
            input.id.clone(),
            SessionPayload::Message {
                message: input.into_message(),
            },
        )?;
        self.input_queue.items.remove(index);
        if let Err(err) = self.save_input_queue(&self.input_queue.items) {
            tracing::warn!("Could not compact the consumed input queue: {err}");
        }
        Ok(saved)
    }

    pub(crate) fn remove_input(
        &mut self,
        mode: &str,
        item_id: &str,
    ) -> AppResult<Option<QueuedInput>> {
        let Some(index) = self.find_input(None, Some(mode), Some(item_id)) else {
            return Ok(None);
        };
        let mut next = self.input_queue.items.clone();
        let removed = next.remove(index);
        self.save_input_queue(&next)?;
        self.input_queue.items = next;
        Ok(Some(removed.input))
    }

    pub(crate) fn edit_input(
        &mut self,
        mode: &str,
        item_id: &str,
        text: &str,
    ) -> AppResult<Option<QueuedInput>> {
        let Some(index) = self.find_input(None, Some(mode), Some(item_id)) else {
            return Ok(None);
        };
        let mut next = self.input_queue.items.clone();
        let item = &mut next[index].input;
        let attached_files = item
            .text
            .split_once("\n\n<attached_files>\n")
            .filter(|(_, tail)| tail.ends_with("\n</attached_files>"))
            .map(|(_, tail)| tail);
        let text = text.trim();
        if text.is_empty() && item.images.is_empty() && attached_files.is_none() {
            return Err(AppError::InvalidArg(
                "Queued message cannot be empty".into(),
            ));
        }
        item.text = match attached_files {
            Some(files) => format!("{text}\n\n<attached_files>\n{files}"),
            None => text.into(),
        };
        let updated = item.clone();
        self.save_input_queue(&next)?;
        self.input_queue.items = next;
        Ok(Some(updated))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::settings::{PiSettings, ThinkingLevel};
    use crate::llm::ImageAttachment;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("pragent-queue-{}", uuid::Uuid::new_v4())))
        }

        fn session(&self) -> SessionManager {
            SessionManager::create_with_options(
                &self.0,
                Some(&self.0),
                true,
                "",
                "",
                ThinkingLevel::Off,
                None,
            )
            .unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            for entry in std::fs::read_dir(&self.0).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_file() {
                    let _ = std::fs::remove_file(path);
                } else {
                    let _ = std::fs::remove_dir(path);
                }
            }
            let _ = std::fs::remove_dir(&self.0);
        }
    }

    #[test]
    fn queue_reopens_by_session_without_replay_and_preserves_edits_and_attachments() {
        let fixture = Fixture::new();
        let mut mgr = fixture.session();
        let mut item = QueuedInput::new(
            "先检查\n\n<attached_files>\n附件内容\n</attached_files>".into(),
            vec![ImageAttachment {
                data: "aW1hZ2U=".into(),
                mime_type: "image/png".into(),
                name: None,
            }],
            "steer",
        );
        let other = QueuedInput::new("再总结".into(), Vec::new(), "followUp");
        mgr.enqueue_input("old-run", item.clone()).unwrap();
        mgr.enqueue_input("old-run", other.clone()).unwrap();
        assert_eq!(mgr.live_inputs("old-run").0.len(), 1);
        assert_eq!(mgr.live_inputs("old-run").1.len(), 1);
        assert_eq!(mgr.recovered_inputs(Some("old-run")).len(), 0);
        let fork = mgr
            .fork_from_in(mgr.active_leaf_id.as_deref().unwrap(), Some(&fixture.0))
            .unwrap();
        assert!(!fork.has_pending_inputs());
        assert!(!queue_path(&fork.file_path).exists());
        let mut reopened = SessionManager::open(&mgr.file_path).unwrap();
        assert_eq!(reopened.recovered_inputs(None).len(), 2);
        assert!(reopened.has_pending_inputs());
        assert!(!reopened.has_live_input("next-run", "steer"));
        assert!(reopened
            .consume_live_input("next-run", "followUp")
            .unwrap()
            .is_none());
        assert!(reopened
            .build_context(&PiSettings::default())
            .llm_messages
            .is_empty());
        item.text = "先核对\n\n<attached_files>\n附件内容\n</attached_files>".into();
        assert_eq!(
            reopened
                .edit_input("steer", &item.id, "先核对")
                .unwrap()
                .unwrap()
                .text,
            item.text
        );
        assert!(reopened
            .remove_input("followUp", &other.id)
            .unwrap()
            .is_some());
        let mut reopened = SessionManager::open(&mgr.file_path).unwrap();
        assert_eq!(reopened.recovered_inputs(None)[0].text, item.text);
        let saved = reopened.consume_recovered_input(&item.id).unwrap().unwrap();
        assert_eq!(saved.id, item.id);
        let SessionPayload::Message { message } = saved.payload else {
            panic!("expected a user message");
        };
        assert_eq!(
            serde_json::to_value(message).unwrap(),
            serde_json::to_value(item.into_message()).unwrap()
        );
        assert!(!SessionManager::open(&mgr.file_path)
            .unwrap()
            .has_pending_inputs());
    }

    #[test]
    fn restored_stale_queue_cannot_duplicate_a_message_even_on_another_branch() {
        let fixture = Fixture::new();
        let mut mgr = fixture.session();
        let anchor = mgr.active_leaf_id.clone();
        let input = QueuedInput::new("once".into(), Vec::new(), "steer");
        mgr.enqueue_input("a", input.clone()).unwrap();
        let path = queue_path(&mgr.file_path);
        let stale = std::fs::read(&path).unwrap();
        mgr.append_payload_under(None, SessionPayload::SessionInfo { name: None })
            .unwrap();
        assert!(mgr.recovered_inputs(None).is_empty());
        assert!(mgr.has_pending_inputs());
        assert!(mgr.consume_recovered_input(&input.id).unwrap().is_none());
        mgr.append_payload_under(anchor.clone(), SessionPayload::SessionInfo { name: None })
            .unwrap();
        assert_eq!(
            mgr.consume_live_input("a", "steer").unwrap().unwrap().id,
            input.id
        );
        mgr.append_payload_under(anchor, SessionPayload::SessionInfo { name: None })
            .unwrap();
        std::fs::write(path, stale).unwrap();
        let mut reopened = SessionManager::open(&mgr.file_path).unwrap();
        assert!(!reopened.has_pending_inputs());
        assert!(reopened
            .consume_recovered_input(&input.id)
            .unwrap()
            .is_none());
        assert_eq!(
            reopened
                .entries
                .iter()
                .filter(|entry| entry.id == input.id)
                .count(),
            1
        );
    }

    #[test]
    fn io_errors_do_not_accept_new_input_or_drop_an_uncommitted_item() {
        let fixture = Fixture::new();
        let mut mgr = fixture.session();
        let item = QueuedInput::new("keep me".into(), Vec::new(), "followUp");
        let queue = queue_path(&mgr.file_path);
        std::fs::create_dir(&queue).unwrap();
        assert!(mgr.enqueue_input("run", item.clone()).is_err());
        assert!(mgr.recovered_inputs(None).is_empty());
        std::fs::remove_dir(&queue).unwrap();
        mgr.enqueue_input("run", item.clone()).unwrap();
        let transcript = mgr.file_path.with_extension("backup");
        std::fs::rename(&mgr.file_path, &transcript).unwrap();
        assert!(mgr.consume_recovered_input(&item.id).is_err());
        assert_eq!(mgr.recovered_inputs(None)[0].id, item.id);
        std::fs::rename(transcript, &mgr.file_path).unwrap();
        assert_eq!(
            SessionManager::open(&mgr.file_path)
                .unwrap()
                .recovered_inputs(None)[0]
                .id,
            item.id
        );
        std::fs::write(&queue, b"broken").unwrap();
        let mut reopened = SessionManager::open(&mgr.file_path).unwrap();
        assert!(!reopened.load_warnings.is_empty());
        assert!(reopened.enqueue_input("run", item).is_err());
        assert_eq!(std::fs::read(&queue).unwrap(), b"broken");
    }
}

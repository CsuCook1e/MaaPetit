//! Agent 相关命令
//!
//! 提供 MaaFramework Agent 启动和管理功能

use log::{debug, error, info, warn};
use std::collections::{HashMap, VecDeque};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use crate::events::{AgentEventPayload, RadiantCatchData};
use chrono::Local;
use serde::Deserialize;

use crate::events::{CoreEvent, EventBus};
use maa_framework::agent_client::AgentClient;
use maa_framework::resource::Resource;
use maa_framework::tasker::Tasker;
use maapetit_hdr::{BoundAgentClient, BoundTasker, ManagedController};

use super::types::{AgentConfig, MaaState, TaskStart};
use super::utils::{emit_instance_callback, handle_task_callback_for_sink};
use crate::agent::{Agent, Process};
use maapetit_storage::{get_logs_dir, normalize_path};
use regex::Regex;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

#[cfg(windows)]
mod job_object;
#[cfg(windows)]
pub(crate) use job_object::agent_process_job;
#[cfg(windows)]
pub use job_object::child_process_job;

mod events;
use events::*;

mod launch;
pub use launch::*;

mod lifecycle;
pub use lifecycle::*;

#[cfg(test)]
mod tests;

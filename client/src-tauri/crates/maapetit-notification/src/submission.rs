//! Own the lifecycle of a single destination, including every segment.
//! Adapters prepare a request and interpret its reply. Only submit() may
//! transition a live request from not_started to in_flight.
use super::{
    report_reqwest_error, ChannelDeliveryResult, CurrentSegment, DeliveryCode, DeliveryPhase,
    DeliveryStatus, NotificationChannelResult, NotificationOperation,
    RequestStage, SegmentState, CHANNEL_TIMEOUT_SECS,
};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

pub(super) type Failure = (DeliveryCode, String);
pub(super) type Deadline = tokio::time::Instant;
pub(super) type Progress = Arc<Mutex<DeliveryProgress>>;

#[derive(Default)]
pub(super) struct DeliveryProgress {
    guard: Option<maapetit_config::NotificationGuard>,
    phase: DeliveryPhase,
    accepted: usize,
    total: Option<usize>,
    segment: CurrentSegment,
    failure: Option<Failure>,
}

pub(super) fn interrupted() -> Failure {
    (DeliveryCode::Interrupted, "通知授权或事件已失效".into())
}

fn authorize(
    guard: Option<&maapetit_config::NotificationGuard>,
    deadline: Deadline,
    mark: impl FnOnce() -> Result<(), Failure>,
) -> Result<(), Failure> {
    let in_time = || Deadline::now() < deadline;
    let result = match guard {
        Some(guard) => guard.try_start(in_time, mark),
        None => in_time().then(mark),
    };
    result.unwrap_or_else(|| {
        if in_time() {
            Err(interrupted())
        } else {
            Err((DeliveryCode::Deadline, "通知投递超时".into()))
        }
    })
}

impl DeliveryProgress {
    pub(super) fn shared(guard: Option<maapetit_config::NotificationGuard>) -> Progress {
        Arc::new(Mutex::new(Self {
            guard,
            ..Default::default()
        }))
    }

    /// Synthetic receipts have no transport, host or authorization.
    pub(super) fn simulated_response() -> Self {
        let mut progress = Self::default();
        progress.prepare(1, 1, DeliveryPhase::Response);
        progress.segment.state = SegmentState::InFlight;
        progress
    }

    /// A permit covers one submission. Implicit retries and redirects must not
    /// replay that request. Preserve legacy webhook tests and direct callers.
    fn client_builder(&self, operation: NotificationOperation) -> reqwest::ClientBuilder {
        let builder = reqwest::Client::builder();
        if self.guard.is_some()
            || matches!(
                operation,
                NotificationOperation::QqSend | NotificationOperation::ServerChanMax
            )
        {
            builder
                .retry(reqwest::retry::never())
                .redirect(reqwest::redirect::Policy::none())
        } else {
            builder
        }
    }

    pub(super) fn prepare(&mut self, index: usize, total: usize, phase: DeliveryPhase) {
        self.total = Some(total);
        self.phase = phase;
        self.segment = CurrentSegment {
            index: Some(index),
            state: SegmentState::NotStarted,
        };
    }

    /// Start each segment from not_started. A revoked QQ target must not even
    /// request a new token. The separate final check still covers the wait.
    pub(super) fn prepare_token(
        &mut self,
        index: usize,
        total: usize,
        deadline: Deadline,
    ) -> Result<(), Failure> {
        self.prepare(index, total, DeliveryPhase::Token);
        authorize(self.guard.as_ref(), deadline, || Ok(()))
    }

    /// No network future is polled while marking a segment as submitted.
    pub(super) fn begin_send(
        &mut self,
        deadline: Deadline,
        current: impl FnOnce() -> bool,
    ) -> Result<(), Failure> {
        authorize(self.guard.as_ref(), deadline, || {
            if !current() {
                return Err(interrupted());
            }
            self.phase = DeliveryPhase::Send;
            self.segment.state = SegmentState::InFlight;
            Ok(())
        })
    }

    fn response_received(&mut self) {
        debug_assert_eq!(self.segment.state, SegmentState::InFlight);
        self.phase = DeliveryPhase::Response;
    }

    pub(super) fn connecting(&mut self) {
        self.phase = DeliveryPhase::Connect;
    }

    pub(super) fn record_failure(&mut self, code: DeliveryCode, message: String) {
        // Only explicit rejections resolve an in-flight segment. A lost
        // response must remain unknown to prevent unsafe automatic retries.
        if matches!(
            code,
            DeliveryCode::QqRejected
                | DeliveryCode::WebhookHttpError
                | DeliveryCode::ServerChanMaxRejected
                | DeliveryCode::ServerChanMaxRateLimited
                | DeliveryCode::WeixinRevoked
                | DeliveryCode::WeixinRejected
        ) {
            self.segment.state = SegmentState::Rejected;
        }
        self.failure = Some((code, message));
    }

    pub(super) fn finish(&mut self, result: Result<(), Failure>) {
        if let Err((code, message)) = result {
            self.record_failure(code, message);
        }
    }

    pub(super) fn accept(&mut self) {
        self.accepted += 1;
        self.segment.state = SegmentState::Accepted;
        if self.total == Some(self.accepted) {
            self.phase = DeliveryPhase::Finished;
        }
    }

    pub(super) fn snapshot(
        &self,
        id: &str,
        kind: &str,
        timed_out: bool,
    ) -> ChannelDeliveryResult {
        let mut current_segment = self.segment;
        let status = if current_segment.state == SegmentState::InFlight {
            current_segment.state = SegmentState::Unknown;
            DeliveryStatus::Unknown
        } else if self.total == Some(self.accepted) && self.accepted > 0 {
            DeliveryStatus::Accepted
        } else if self.accepted > 0 {
            DeliveryStatus::Partial
        } else if self.failure.as_ref().is_some_and(|(code, _)| {
            !matches!(code, DeliveryCode::Deadline | DeliveryCode::Interrupted)
        }) {
            DeliveryStatus::Failed
        } else {
            DeliveryStatus::NotAttempted
        };
        let error = match status {
            DeliveryStatus::Accepted => None,
            DeliveryStatus::Unknown => {
                let detail = match &self.failure {
                    Some((
                        DeliveryCode::WeixinUnconfirmed
                        | DeliveryCode::ServerChanMaxUnavailable
                        | DeliveryCode::ServerChanMaxUnconfirmed,
                        detail,
                    )) => detail.as_str(),
                    _ => "",
                };
                Some(format!(
                    "{detail}投递结果未知，请先确认是否收到，以免重复发送。"
                ))
            }
            DeliveryStatus::Partial => {
                let mut summary =
                    format!("部分受理（{} 段）。请先核对已收到的内容。", self.accepted);
                if let Some((
                    DeliveryCode::QqRejected
                    | DeliveryCode::ServerChanMaxRejected
                    | DeliveryCode::ServerChanMaxRateLimited,
                    detail,
                )) = &self.failure
                {
                    summary.push_str(detail);
                }
                Some(summary)
            }
            DeliveryStatus::NotAttempted => Some("投递已截止或中止，尚未发起消息请求。".into()),
            DeliveryStatus::Failed => self.failure.as_ref().map(|(_, message)| message.clone()),
        };
        let safe_error_code = (status != DeliveryStatus::Accepted).then(|| {
            self.failure
                .as_ref()
                .map(|(code, _)| *code)
                .unwrap_or(if timed_out {
                    DeliveryCode::Deadline
                } else {
                    DeliveryCode::Interrupted
                })
        });
        ChannelDeliveryResult {
            legacy: NotificationChannelResult {
                id: id.to_owned(),
                kind: kind.to_owned(),
                success: status == DeliveryStatus::Accepted,
                error,
            },
            status,
            phase: self.phase,
            accepted_segments: self.accepted,
            total_segments: self.total,
            current_segment,
            safe_error_code,
        }
    }
}

pub(super) async fn before_deadline<F: std::future::Future>(
    deadline: Deadline,
    future: F,
) -> Result<F::Output, Failure> {
    let timeout = || (DeliveryCode::Deadline, "通知投递超时".to_string());
    if Deadline::now() >= deadline {
        return Err(timeout());
    }
    let result = tokio::time::timeout_at(deadline, future).await;
    if Deadline::now() >= deadline {
        return Err(timeout());
    }
    result.map_err(|_| timeout())
}

pub(super) fn request_deadline(deadline: Deadline) -> Deadline {
    deadline.min(Deadline::now() + Duration::from_secs(CHANNEL_TIMEOUT_SECS))
}

/// Delay even constructing the send future until the host commits to this
/// segment. Neither the progress lock nor the config lock spans an await.
pub(super) async fn submit<F: std::future::Future>(
    progress: &Progress,
    deadline: Deadline,
    current: impl FnOnce() -> bool,
    send: impl FnOnce() -> F,
) -> Result<F::Output, Failure> {
    before_deadline(deadline, async {
        progress
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .begin_send(deadline, current)?;
        let reply = send().await;
        progress
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .response_received();
        Ok(reply)
    })
    .await?
}

pub(super) async fn send_request(
    operation: NotificationOperation,
    client: &reqwest::Client,
    request: reqwest::Request,
    deadline: Deadline,
    progress: &Progress,
) -> Result<reqwest::Response, Failure> {
    submit(progress, deadline, || true, || client.execute(request))
        .await?
        .map_err(|error| {
            report_reqwest_error(operation, RequestStage::RequestSend, &error, None);
            (DeliveryCode::RequestFailed, "消息请求结果未知".into())
        })
}

pub(super) fn delivery_client(
    progress: &Progress,
    operation: NotificationOperation,
) -> Result<reqwest::Client, Failure> {
    let builder = progress
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .client_builder(operation);
    builder.build().map_err(|error| {
        (
            DeliveryCode::ClientInit,
            report_reqwest_error(operation, RequestStage::ClientBuild, &error, None),
        )
    })
}

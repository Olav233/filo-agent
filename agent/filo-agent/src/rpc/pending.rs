use std::{
    collections::HashMap,
    fmt, io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use filo_protocol::{
    Message,
    events::{CancelRequest, NotificationBody},
    requests::{HostRequest, InitializeParams, RequestBody},
    rpc::{Id, Notification, Request, RpcError, SuccessResponse},
};
use tokio::sync::oneshot;

use super::outbox::Outbox;

type Reply = Result<SuccessResponse, CallError>;

pub enum CallError {
    Cancelled,
    Disconnected,
    InvalidReply,
    Remote(RpcError),
}

impl fmt::Debug for CallError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => formatter.write_str("Cancelled"),
            Self::Disconnected => formatter.write_str("Disconnected"),
            Self::InvalidReply => formatter.write_str("InvalidReply"),
            Self::Remote(error) => formatter.debug_tuple("Remote").field(&error.code).finish(),
        }
    }
}

#[derive(Default)]
pub(super) struct Pending {
    next: AtomicU64,
    state: Mutex<PendingState>,
}

#[derive(Default)]
struct PendingState {
    closed: bool,
    waiters: HashMap<u64, oneshot::Sender<Reply>>,
}

impl Pending {
    fn register(self: &Arc<Self>) -> io::Result<PendingRequest> {
        let id = self
            .next
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
            .map_err(|_| io::Error::other("RPC request ids exhausted"))?;
        let (sender, receiver) = oneshot::channel();
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "RPC peer disconnected",
            ));
        }
        state.waiters.insert(id, sender);
        Ok(PendingRequest {
            id,
            receiver,
            pending: self.clone(),
        })
    }

    fn remove(&self, id: u64) -> Option<oneshot::Sender<Reply>> {
        self.state.lock().unwrap().waiters.remove(&id)
    }

    pub(super) fn resolve(&self, id: &Id, reply: Reply) {
        if let Id::Number(number) = id
            && let Some(id) = number.as_u64()
            && let Some(waiter) = self.remove(id)
        {
            let _ = waiter.send(reply);
        }
    }

    pub(super) fn disconnect(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        for (_, waiter) in state.waiters.drain() {
            let _ = waiter.send(Err(CallError::Disconnected));
        }
    }
}

pub struct PendingRequest {
    id: u64,
    receiver: oneshot::Receiver<Reply>,
    pending: Arc<Pending>,
}

impl PendingRequest {
    pub fn id(&self) -> u64 {
        self.id
    }

    /// Use `Connection::cancel` to notify the peer before abandoning a call.
    pub async fn wait(mut self) -> Reply {
        self.response().await
    }

    // Keep the request registered when a select branch stops polling the reply.
    // The owner may still need to notify the core that it was withdrawn.
    pub(crate) async fn response(&mut self) -> Reply {
        (&mut self.receiver)
            .await
            .unwrap_or(Err(CallError::Disconnected))
    }
}

impl Drop for PendingRequest {
    fn drop(&mut self) {
        self.pending.remove(self.id);
    }
}

#[derive(Clone)]
pub struct Connection {
    outbox: Arc<Outbox>,
    pending: Arc<Pending>,
    initialization: Arc<InitializeParams>,
}

impl Connection {
    pub(super) fn new(
        outbox: Arc<Outbox>,
        pending: Arc<Pending>,
        initialization: InitializeParams,
    ) -> Self {
        Self {
            outbox,
            pending,
            initialization: Arc::new(initialization),
        }
    }

    pub fn initialization(&self) -> &InitializeParams {
        &self.initialization
    }

    pub async fn request(&self, request: HostRequest) -> io::Result<PendingRequest> {
        let pending = self.pending.register()?;
        let request = Request::new(
            Id::Number(pending.id.into()),
            &RequestBody::HostRequest(request),
        )?;
        self.outbox.send(Message::Request(request)).await?;
        Ok(pending)
    }

    pub async fn cancel(&self, id: u64) -> io::Result<bool> {
        let message = Notification::new(&NotificationBody::CancelRequest(CancelRequest {
            id: Id::Number(id.into()),
        }))?;
        self.outbox
            .send_committed(Message::Notification(message), || {
                let Some(waiter) = self.pending.remove(id) else {
                    return false;
                };
                let _ = waiter.send(Err(CallError::Cancelled));
                true
            })
            .await
    }

    pub async fn notify(&self, event: &NotificationBody) -> io::Result<()> {
        self.outbox
            .send(Message::Notification(Notification::new(event)?))
            .await
    }

    pub(crate) async fn notify_committed(
        &self,
        event: &NotificationBody,
        commit: impl FnOnce(),
    ) -> io::Result<()> {
        let message = Message::Notification(Notification::new(event)?);
        self.outbox
            .send_committed(message, || {
                commit();
                true
            })
            .await
            .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn disconnect_fails_all_waiters_once_and_prevents_new_requests() {
        let pending = Arc::new(Pending::default());
        let first = pending.register().unwrap();
        let second = pending.register().unwrap();
        pending.disconnect();
        assert!(matches!(first.wait().await, Err(CallError::Disconnected)));
        assert!(matches!(second.wait().await, Err(CallError::Disconnected)));
        assert!(pending.state.lock().unwrap().waiters.is_empty());
        assert!(pending.register().is_err());
    }
}

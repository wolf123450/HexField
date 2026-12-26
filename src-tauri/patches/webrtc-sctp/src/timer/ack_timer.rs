use std::sync::{Arc, Weak};

use async_trait::async_trait;
use tokio::sync::mpsc::error::TryRecvError;
use tokio::sync::{mpsc, Mutex};
use tokio::time::Duration;

pub(crate) const ACK_INTERVAL: Duration = Duration::from_millis(200);

/// ackTimerObserver is the interface to an ack timer observer.
// async_trait expands to a #[must_use] fn returning a #[must_use] future (rustc 1.99 clippy)
#[allow(clippy::double_must_use)]
#[async_trait]
pub(crate) trait AckTimerObserver {
    async fn on_ack_timeout(&mut self);
}

/// ackTimer provides the retnransmission timer conforms with RFC 4960 Sec 6.3.1
#[derive(Default, Debug)]
pub(crate) struct AckTimer<T: 'static + AckTimerObserver + Send> {
    pub(crate) timeout_observer: Weak<Mutex<T>>,
    pub(crate) interval: Duration,
    // HexField patch: shared with the timer task, so the task can mark the
    // timer idle when it fires (see PATCHES.md, "Delayed SACK never sent").
    pub(crate) close_tx: Arc<std::sync::Mutex<Option<mpsc::Sender<()>>>>,
}

impl<T: 'static + AckTimerObserver + Send> AckTimer<T> {
    /// newAckTimer creates a new acknowledgement timer used to enable delayed ack.
    pub(crate) fn new(timeout_observer: Weak<Mutex<T>>, interval: Duration) -> Self {
        AckTimer {
            timeout_observer,
            interval,
            close_tx: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    /// start starts the timer.
    pub(crate) fn start(&mut self) -> bool {
        let mut slot = lock_slot(&self.close_tx);
        // this timer is already running
        if slot.is_some() {
            return false;
        }

        let (close_tx, mut close_rx) = mpsc::channel(1);
        let interval = self.interval;
        let timeout_observer = self.timeout_observer.clone();
        let task_slot = Arc::clone(&self.close_tx);

        tokio::spawn(async move {
            let timer = tokio::time::sleep(interval);
            tokio::pin!(timer);

            tokio::select! {
                _ = timer.as_mut() => {
                    // HexField patch: upstream left `close_tx` set after the
                    // timer fired, so every later start() returned false and
                    // no delayed SACK was sent until the next DATA chunk
                    // arrived; the peer's T3-rtx timer fired instead.
                    let observer = timeout_observer.upgrade();
                    let mut observer = match &observer {
                        Some(observer) => Some(observer.lock().await),
                        None => None,
                    };
                    // stop() may have run while this task waited for the
                    // observer lock; then the timeout is stale.
                    let armed = {
                        let mut slot = lock_slot(&task_slot);
                        if matches!(close_rx.try_recv(), Err(TryRecvError::Disconnected)) {
                            false
                        } else {
                            // The slot still holds this task's sender.
                            *slot = None;
                            true
                        }
                    };
                    if armed {
                        if let Some(observer) = observer.as_mut() {
                            observer.on_ack_timeout().await;
                        }
                    }
                }
                _ = close_rx.recv() => {},
            }
        });

        *slot = Some(close_tx);
        true
    }

    /// stops the timer. this is similar to stop() but subsequent start() call
    /// will fail (the timer is no longer usable)
    pub(crate) fn stop(&mut self) {
        lock_slot(&self.close_tx).take();
    }

    /// isRunning tests if the timer is running.
    /// Debug purpose only
    pub(crate) fn is_running(&self) -> bool {
        lock_slot(&self.close_tx).is_some()
    }
}

fn lock_slot(
    slot: &std::sync::Mutex<Option<mpsc::Sender<()>>>,
) -> std::sync::MutexGuard<'_, Option<mpsc::Sender<()>>> {
    slot.lock().unwrap_or_else(|e| e.into_inner())
}
